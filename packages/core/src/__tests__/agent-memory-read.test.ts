import { createHash, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import { requirePool, closePool } from "../db/pool.js";
import { saveBook, deleteBook } from "../db/book-store.js";
import type { MemoryReadSnapshot, MemoryScope, SourceEvidence } from "@skoob/memory/contracts";
import type { Pool } from "pg";

afterAll(closePool);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const scope = (overrides: Partial<MemoryScope> = {}): MemoryScope => ({
  ownerId: randomUUID(), domain: "book", domainId: randomUUID(), branchKey: "main", ...overrides,
});
const store = () => new AgentMemoryStore(requirePool());
const audit = { actorId: "test-host", reason: "verified author memory", policyVersion: "memory-read-test-v1" };

async function source(s: MemoryScope, text = "source body", sourceRef = "story/source.md"): Promise<SourceEvidence> {
  await saveBook({ id:s.domainId, title:"memory read fixture" },s.ownerId);
  const saved = await store().recordSource(s,{commandKey:randomUUID(),sourceRef,contentHash:hash(text),contentRef:`objects/${hash(text)}`});
  return {type:"source",sourceRef,revisionId:saved.revisionId,contentHash:saved.contentHash!};
}

async function accept(
  s: MemoryScope,
  evidence: Array<SourceEvidence | { type:"memory"; logicalKey:string; revisionId:string }>,
  logicalKey: string,
  content: string,
  expectedRevision: string | null = null,
) {
  const candidate = await store().propose(s,{commandKey:randomUUID(),logicalKey,kind:"fact",content,expectedRevision,evidence,audit});
  const decision = await store().accept(s,{commandKey:randomUUID(),revisionId:candidate.revisionId,audit});
  expect(decision.status).toBe("accepted");
  return candidate.revisionId;
}

const freeze = (s: MemoryScope, grants: SourceEvidence[]) => store().freezeRead(s,grants);
const staleError = "MEMORY_READ_SNAPSHOT_STALE";

async function measureQueries<T>(action: (readStore: AgentMemoryStore) => Promise<T>): Promise<{ result:T; queryCount:number }> {
  let queryCount = 0;
  const pool = requirePool();
  const countedPool = new Proxy(pool,{
    get(target,property) {
      if (property === "connect") return async () => {
        const client = await target.connect();
        return new Proxy(client,{
          get(current,clientProperty) {
            if (clientProperty === "query") {
              const query = current.query.bind(current);
              return (...args: unknown[]) => {
                queryCount++;
                return (query as unknown as (...parameters: unknown[])=>Promise<unknown>)(...args);
              };
            }
            const value = Reflect.get(current,clientProperty,current);
            return typeof value === "function" ? value.bind(current) : value;
          },
        });
      };
      const value = Reflect.get(target,property,target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Pool;
  const result = await action(new AgentMemoryStore(countedPool));
  return {result,queryCount};
}

describe("frozen accepted-memory reads", () => {
  it("isolates owner, book, and branch scopes and freezes accepted author-visible revisions only", async () => {
    const s = scope(); const origin = await source(s);
    const acceptedRevision = await accept(s,[origin],"known","accepted author fact");
    const pending = await store().propose(s,{commandKey:randomUUID(),logicalKey:"pending",kind:"note",content:"not yet accepted",
      expectedRevision:null,evidence:[origin],audit});
    const frozen = await freeze(s,[origin]);
    expect(frozen.entries).toEqual([{logicalKey:"known",revisionId:acceptedRevision,contentHash:hash("accepted author fact")}]);
    expect((await store().freezeRead({...s,branchKey:"alternate"},[])).entries).toEqual([]);
    await expect(store().freezeRead({...s,branchKey:"alternate"},[origin])).rejects.toThrow("MEMORY_READ_SOURCE_STALE");
    await expect(store().freezeRead({...s,ownerId:randomUUID()},[origin])).rejects.toThrow("MEMORY_SCOPE_NOT_FOUND");
    await expect(store().freezeRead({...s,domainId:randomUUID()},[origin])).rejects.toThrow("MEMORY_SCOPE_NOT_FOUND");
    expect(frozen.entries.some(entry=>entry.revisionId===pending.revisionId)).toBe(false);
  });

  it("requires exact current source grants and returns no entries when no sources are granted", async () => {
    const s = scope(); const origin = await source(s); await accept(s,[origin],"known","body");
    expect((await freeze(s,[])).entries).toEqual([]);
    await expect(freeze(s,[{...origin,contentHash:hash("forged")}])).rejects.toThrow("MEMORY_READ_SOURCE_STALE");
    await expect(freeze(s,[origin,origin])).rejects.toThrow("MEMORY_READ_SOURCE_INVALID");
    await source(s,"replacement",origin.sourceRef);
    await expect(freeze(s,[origin])).rejects.toThrow("MEMORY_READ_SOURCE_STALE");
  });

  it("excludes a dependent memory with an unauthorized source closure before matching and paging", async () => {
    const s = scope(); const allowed = await source(s,"allowed","story/allowed.md");
    const hidden = await source(s,"hidden","story/hidden.md");
    const baseRevision = await accept(s,[allowed],"a-base","needle base fact");
    await accept(s,[{type:"memory",logicalKey:"a-base",revisionId:baseRevision},hidden],"b-derived","needle derived fact");
    const frozen = await freeze(s,[allowed]);
    expect(frozen.entries.map(entry=>entry.logicalKey)).toEqual(["a-base"]);
    const result = await store().searchRead(frozen,"needle",{limit:1});
    expect(result.items.map(item=>item.logicalKey)).toEqual(["a-base"]);
    expect(result.nextOffset).toBeNull();
  });

  it("excludes a derived memory when an accepted dependency loses author access", async () => {
    const s = scope(); const origin = await source(s);
    const base = await accept(s,[origin],"base","private upstream fact");
    const derived = await accept(s,[{type:"memory",logicalKey:"base",revisionId:base}],"derived","derived author fact");
    await requirePool().query("DELETE FROM agent_memory_access WHERE owner_id=$1 AND revision_id=$2 AND audience='author'",[s.ownerId,base]);
    const frozen = await freeze(s,[origin]);
    expect(frozen.entries.map(entry=>entry.revisionId)).not.toContain(derived);
  });

  it("orders by logical key, paginates deterministically, and excludes memories accepted after freeze", async () => {
    const s = scope(); const origin = await source(s);
    const ids = new Map<string,string>();
    for (const key of ["charlie","alpha","bravo"]) ids.set(key,await accept(s,[origin],key,`shared phrase ${key}`));
    const frozen = await freeze(s,[origin]);
    const late = await accept(s,[origin],"delta","shared phrase delta");
    const first = await store().searchRead(frozen,"  phrase  ",{limit:2});
    expect(first.items.map(item=>item.logicalKey)).toEqual(["alpha","bravo"]);
    expect(first.nextOffset).toBe(2);
    const second = await store().searchRead(frozen,"phrase",{offset:first.nextOffset!,limit:2});
    expect(second.items.map(item=>item.logicalKey)).toEqual(["charlie"]);
    expect(second.nextOffset).toBeNull();
    expect([...first.items,...second.items].some(item=>item.revisionId===late)).toBe(false);
    expect(first.items.every(item=>item.brief.length<=160 && item.contentHash===hash(`shared phrase ${item.logicalKey}`))).toBe(true);
    expect(first.snapshotDigest).toBe(frozen.digest);
    const recent = await store().searchRead(frozen, "", { limit: 2 });
    expect(recent.items.map(item => item.logicalKey)).toEqual(["bravo", "alpha"]);
    expect(ids.size).toBe(3);
  });

  it("fails immediately when a frozen source, accepted head, author access, or book is no longer current", async () => {
    const s = scope(); const origin = await source(s); const first = await accept(s,[origin],"known","first body");
    const sourceSnapshot = await freeze(s,[origin]);
    await source(s,"changed source",origin.sourceRef);
    await expect(store().assertReadSnapshot(sourceSnapshot)).rejects.toThrow(staleError);

    const currentSource = (await store().readSource(s,origin.sourceRef))!;
    const currentGrant: SourceEvidence = {type:"source",sourceRef:origin.sourceRef,revisionId:currentSource.revisionId,contentHash:currentSource.contentHash!};
    const replacement = await accept(s,[currentGrant],"known","replacement body",first);
    const memorySnapshot = await freeze(s,[currentGrant]);
    await accept(s,[currentGrant],"known","newer replacement",replacement);
    await expect(store().assertReadSnapshot(memorySnapshot)).rejects.toThrow(staleError);

    const accessSnapshot = await freeze(s,[currentGrant]);
    const latest = accessSnapshot.entries[0]!.revisionId;
    await requirePool().query("DELETE FROM agent_memory_access WHERE owner_id=$1 AND revision_id=$2 AND audience='author'",[s.ownerId,latest]);
    await expect(store().assertReadSnapshot(accessSnapshot)).rejects.toThrow(staleError);

    const bookSnapshot = await freeze(s,[currentGrant]);
    await deleteBook(s.domainId);
    await expect(store().assertReadSnapshot(bookSnapshot)).rejects.toThrow(staleError);
  });

  it("validates snapshot digests, enforces frozen detail scope, and survives store recreation", async () => {
    const s = scope(); const origin = await source(s); const revision = await accept(s,[origin],"known","detail body");
    const frozen = await freeze(s,[origin]);
    const restarted = new AgentMemoryStore(requirePool());
    expect((await restarted.searchRead(frozen,"detail")).items[0]?.revisionId).toBe(revision);
    const otherScope = await freeze({...s,branchKey:"other"},[]);
    await expect(restarted.readDetail(frozen,randomUUID())).rejects.toThrow("MEMORY_READ_OUT_OF_SCOPE");
    await expect(restarted.readDetail(otherScope,revision)).rejects.toThrow("MEMORY_READ_OUT_OF_SCOPE");
    const tampered = {...frozen,entries:[{...frozen.entries[0]!,contentHash:hash("tampered")}]};
    await expect(restarted.assertReadSnapshot(tampered)).rejects.toThrow("MEMORY_READ_SNAPSHOT_INVALID");
  });

  it("enforces query and page budgets and caps returned detail bodies", async () => {
    const s = scope(); const origin = await source(s); const longText = "x".repeat(12_050);
    const revision = await accept(s,[origin],"long",longText); const frozen = await freeze(s,[origin]);
    await expect(store().searchRead(frozen,"x".repeat(201))).rejects.toThrow("MEMORY_READ_INVALID_QUERY");
    await expect(store().searchRead(frozen,"x",{offset:-1})).rejects.toThrow("MEMORY_READ_INVALID_OPTIONS");
    await expect(store().searchRead(frozen,"x",{limit:21})).rejects.toThrow("MEMORY_READ_INVALID_OPTIONS");
    await expect(store().readDetail(frozen,revision,{limit:12_001})).rejects.toThrow("MEMORY_READ_INVALID_OPTIONS");
    const first = await store().readDetail(frozen,revision);
    expect(first.content).toHaveLength(12_000); expect(first.totalChars).toBe(12_050); expect(first.nextOffset).toBe(12_000);
    const second = await store().readDetail(frozen,revision,{offset:first.nextOffset!,limit:100});
    expect(second.content).toBe("x".repeat(50)); expect(second.nextOffset).toBeNull();
  });

  it("bounds evidence and label output while paging the full frozen closure", async () => {
    const s = scope(); const grants: SourceEvidence[] = [];
    await saveBook({id:s.domainId,title:"memory evidence page fixture"},s.ownerId);
    for(let index=0;index<23;index++) {
      const sourceRef = `story/${String(index).padStart(3,"0")}/${"x".repeat(270)}`;
      const contentHash = hash(`source-${index}`);
      const saved = await store().recordSource(s,{commandKey:randomUUID(),sourceRef,contentHash,contentRef:`objects/${contentHash}`});
      grants.push({type:"source",sourceRef,revisionId:saved.revisionId,contentHash});
    }
    const logicalKey = "long-memory-label-"+"k".repeat(170);
    const revisionId = await accept(s,grants,logicalKey,"needle in a memory with many source records");
    const frozen = await freeze(s,grants);
    const result = await store().searchRead(frozen,"needle");
    const item = result.items[0]!;
    expect(item.logicalKey).toHaveLength(160); expect(item.logicalKeyTruncated).toBe(true);
    expect(item.evidence).toHaveLength(2); expect(item.evidenceCount).toBe(23); expect(item.evidenceNextOffset).toBe(2);
    expect(item.evidence.every(evidence=>evidence.type==="source" && evidence.sourceRef.length<=256 && evidence.referenceTruncated===true)).toBe(true);
    expect(result.snapshotDigest).toBe(frozen.digest);

    const evidenceIds: string[] = [];
    for(let evidenceOffset=0;evidenceOffset<23;evidenceOffset+=5) {
      const page = await store().readDetail(frozen,revisionId,{evidenceOffset,limit:1});
      expect(page.logicalKey).toHaveLength(160); expect(page.logicalKeyTruncated).toBe(true);
      expect(page.evidenceCount).toBe(23); expect(page.evidenceOffset).toBe(evidenceOffset);
      expect(page.evidence.length).toBe(Math.min(5,23-evidenceOffset));
      expect(page.evidence.every(evidence=>evidence.type==="source" && evidence.sourceRef.length<=256 && evidence.referenceTruncated===true)).toBe(true);
      expect(page.snapshotDigest).toBe(frozen.digest);
      evidenceIds.push(...page.evidence.map(evidence=>evidence.revisionId));
    }
    expect(evidenceIds).toEqual([...grants].sort((a,b)=>a.sourceRef.localeCompare(b.sourceRef)).map(evidence=>evidence.revisionId));
    await expect(store().readDetail(frozen,revisionId,{evidenceOffset:-1})).rejects.toThrow("MEMORY_READ_INVALID_OPTIONS");

    const changed = grants[22]!;
    await store().recordSource(s,{commandKey:randomUUID(),sourceRef:changed.sourceRef,contentHash:hash("replaced source"),contentRef:"objects/replaced"});
    await expect(store().readDetail(frozen,revisionId,{evidenceOffset:20})).rejects.toThrow(staleError);
  });

  it("keeps freeze and full snapshot validation query counts bounded for 100 entries and grants", async () => {
    const s = scope(); const grants: SourceEvidence[] = [];
    await saveBook({id:s.domainId,title:"memory query budget fixture"},s.ownerId);
    for(let index=0;index<100;index++) {
      const sourceRef = `story/source-${String(index).padStart(3,"0")}.md`;
      const contentHash = hash(`source-${index}`);
      const saved = await store().recordSource(s,{commandKey:randomUUID(),sourceRef,contentHash,contentRef:`objects/${contentHash}`});
      const grant = {type:"source" as const,sourceRef,revisionId:saved.revisionId,contentHash};
      grants.push(grant);
      await accept(s,[grant],`memory-${String(index).padStart(3,"0")}`,`accepted memory ${index}`);
    }
    const frozenMeasure = await measureQueries(readStore=>readStore.freezeRead(s,grants));
    const frozen = frozenMeasure.result;
    expect(frozenMeasure.queryCount).toBeLessThan(12);
    expect(frozen.entries).toHaveLength(100);
    const measured = await measureQueries(readStore=>readStore.assertReadSnapshot(frozen));
    expect(measured.result).toBeUndefined();
    expect(measured.queryCount).toBeLessThan(12);
  });

  it("uses literal substring search and returns stable empty lists for no matches", async () => {
    const s = scope(); const origin = await source(s); await accept(s,[origin],"known","plain text");
    const frozen = await freeze(s,[origin]);
    expect(await store().searchRead(frozen,"%" )).toMatchObject({items:[],nextOffset:null});
    expect(await store().searchRead(await freeze(s,[]),"")).toMatchObject({items:[],nextOffset:null});
  });
});
