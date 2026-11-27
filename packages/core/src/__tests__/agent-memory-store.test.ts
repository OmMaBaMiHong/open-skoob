import { randomUUID, createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import { requirePool, closePool } from "../db/pool.js";
import { saveBook, deleteBook, readBook } from "../db/book-store.js";
import type { MemoryScope, SourceEvidence } from "@skoob/memory/contracts";

afterAll(closePool);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const scope = (): MemoryScope => ({ ownerId: randomUUID(), domain: "book", domainId: randomUUID(), branchKey: "main" });
const store = () => new AgentMemoryStore(requirePool());
const proposalAudit = {actorId:"test-proposer",reason:"derive from source",policyVersion:"test-policy-v1",taskId:"test-task"};
const acceptMemory = (s: MemoryScope, input: {commandKey:string;revisionId:string}) => store().accept(s,{...input,
  audit:{actorId:"test-host",reason:"verified source",policyVersion:"test-policy-v1"}});
async function source(s: MemoryScope, text = "人物原本身份", ref = "story/characters/a.md") {
  await saveBook({id:s.domainId,title:"memory fixture"},s.ownerId);
  const r = await store().recordSource(s, { commandKey: randomUUID(), sourceRef: ref, contentHash: hash(text), contentRef: `objects/${hash(text)}` });
  return { type: "source" as const, sourceRef: r.sourceRef, revisionId: r.revisionId, contentHash: r.contentHash! };
}
async function proposal(s: MemoryScope, evidence: SourceEvidence, logicalKey = "identity", content = "人物身份摘要", expectedRevision: string | null = null) {
  return store().propose(s, { commandKey: randomUUID(), logicalKey, kind: "fact", content, expectedRevision, evidence: [evidence], audit: proposalAudit });
}

describe("PG persistent memory transactions", () => {
  it("requires and preserves the real proposer audit rather than a synthetic store actor", async () => {
    const s = scope(); const origin = await source(s);
    const input = {commandKey: "audit-proposal", logicalKey: "audit", kind: "note" as const,
      content: "需追溯提出者", expectedRevision: null, evidence: [origin]};
    await expect(store().propose(s, input as never)).rejects.toThrow();
    await store().propose(s, {...input, audit: proposalAudit});
    const event = await requirePool().query("SELECT audit FROM agent_memory_events WHERE owner_id=$1 AND command_key=$2", [s.ownerId,input.commandKey]);
    expect(event.rows[0].audit).toEqual(proposalAudit);
  });

  it("persists source, candidate, acceptance, evidence and an outbox across store recreation", async () => {
    const s = scope(); const origin = await source(s); const p = await proposal(s, origin);
    expect((await store().snapshot(s, ["identity"])).memories).toEqual([]);
    const receipt = await acceptMemory(s, { commandKey: "accept-1", revisionId: p.revisionId });
    expect(receipt.status).toBe("accepted");
    const snap = await store().snapshot(s, ["identity"]);
    expect(snap.memories).toMatchObject([{ revisionId: p.revisionId, content: "人物身份摘要", evidence: [origin] }]);
    expect(snap.staleKeys).toEqual([]);
    const jobs = await requirePool().query("SELECT kind FROM agent_memory_jobs WHERE owner_id=$1", [s.ownerId]);
    expect(jobs.rows.map(r => r.kind).sort()).toEqual(["memory_accepted", "source_changed"]);
  });

  it("replays identical commands and refuses different input under an existing key", async () => {
    const s = scope(); const origin = await source(s);
    const input = { commandKey: "p", logicalKey: "x", kind: "fact" as const, content: "原文", expectedRevision: null, evidence: [origin], audit: proposalAudit };
    const [a,b] = await Promise.all([store().propose(s,input),store().propose(s,input)]);
    expect(a).toEqual(b);
    await expect(store().propose(s,{...input,content:"被更改"})).rejects.toThrow("MEMORY_IDEMPOTENCY_CONFLICT");
    const accept = {commandKey:"a",revisionId:a.revisionId};
    expect(await acceptMemory(s,accept)).toEqual(await acceptMemory(s,accept));
    const rows = await requirePool().query("SELECT action FROM agent_memory_events WHERE owner_id=$1",[s.ownerId]);
    expect(rows.rows.filter(r=>r.action==='accepted')).toHaveLength(1);
  });

  it("allows only one of two candidates based on the same accepted head", async () => {
    const s=scope(); const origin=await source(s);
    const a=await proposal(s,origin,"identity","A");const b=await proposal(s,origin,"identity","B");
    const receipts=await Promise.all([a,b].map(p=>acceptMemory(s,{commandKey:randomUUID(),revisionId:p.revisionId})));
    expect(receipts.map(r=>r.status).sort()).toEqual(["accepted","conflict"]);
    const events=await requirePool().query("SELECT action FROM agent_memory_events WHERE owner_id=$1 AND action='conflict'",[s.ownerId]);
    expect(events.rowCount).toBe(1);
  });

  it("rejects a stale candidate without losing its evidence or advancing the accepted head", async () => {
    const s=scope();const old=await source(s);const p=await proposal(s,old);
    await source(s,"身份发生变化");
    expect(await acceptMemory(s,{commandKey:"a",revisionId:p.revisionId})).toMatchObject({status:"stale"});
    expect((await store().snapshot(s,["identity"])).memories).toEqual([]);
    const rows=await requirePool().query("SELECT count(*)::int n FROM agent_memory_revisions WHERE owner_id=$1",[s.ownerId]);
    expect(rows.rows[0].n).toBe(1);
  });

  it("excludes stale accepted summaries immediately without running any index worker", async () => {
    const s=scope();const old=await source(s);const p=await proposal(s,old);
    await acceptMemory(s,{commandKey:"a",revisionId:p.revisionId});
    const before=await store().snapshot(s,["identity"]);
    await source(s,"新的身份");
    const after=await store().snapshot(s,["identity"]);
    expect(before.memories).toHaveLength(1);expect(after.memories).toEqual([]);expect(after.staleKeys).toEqual(["identity"]);
    expect(before.digest).not.toBe(after.digest);
  });

  it("carries a derived memory's full evidence closure into freshness checks", async () => {
    const s=scope();const origin=await source(s);const a=await proposal(s,origin);
    await acceptMemory(s,{commandKey:"a",revisionId:a.revisionId});
    const b=await store().propose(s,{commandKey:"b",logicalKey:"summary",kind:"summary",content:"派生摘要",expectedRevision:null,audit:proposalAudit,
      evidence:[{type:"memory",logicalKey:"identity",revisionId:a.revisionId}]});
    await acceptMemory(s,{commandKey:"b-accept",revisionId:b.revisionId});
    await source(s,"修改底层来源");
    const snap=await store().snapshot(s,["summary"]);
    expect(snap.memories).toEqual([]);expect(snap.staleKeys).toEqual(["summary"]);
  });

  it("rejects cross-owner/book/branch evidence even when the caller knows the revision id", async () => {
    const s=scope();const origin=await source(s);const p=await proposal(s,origin);
    for(const other of [{...s,ownerId:randomUUID()},{...s,domainId:randomUUID()},{...s,branchKey:"other"}]){
      await expect(proposal(other,origin)).rejects.toThrow(/MEMORY_(SCOPE|EVIDENCE)_NOT_FOUND/u);
      await expect(acceptMemory(other,{commandKey:"a",revisionId:p.revisionId})).rejects.toThrow(/MEMORY_(SCOPE_)?NOT_FOUND/u);
      expect((await store().snapshot(other,["identity"])).memories).toEqual([]);
    }
  });

  it("does not accept a forged hash or a derived dependency on the item being replaced", async () => {
    const s=scope();const origin=await source(s);
    await expect(proposal(s,{...origin,contentHash:hash('forged')})).rejects.toThrow("MEMORY_EVIDENCE_NOT_FOUND");
    const p=await proposal(s,origin);await acceptMemory(s,{commandKey:"a",revisionId:p.revisionId});
    await expect(store().propose(s,{commandKey:"loop",logicalKey:"identity",kind:"summary",content:"递归自身",expectedRevision:p.revisionId,audit:proposalAudit,
      evidence:[{type:"memory",logicalKey:"identity",revisionId:p.revisionId}]})).rejects.toThrow("MEMORY_DEPENDENCY_CYCLE");
  });

  it("source pointer and outbox roll back with the enclosing business transaction", async () => {
    const s=scope();const db=await requirePool().connect();
    await saveBook({id:s.domainId},s.ownerId);
    try {
      await db.query("BEGIN");
      await store().recordSourceInTransaction(db,s,{commandKey:"save",sourceRef:"chapter.md",contentHash:hash("文本"),contentRef:"object/1"});
      await db.query("ROLLBACK");
    }finally{db.release();}
    expect(await store().readSource(s,"chapter.md")).toBeNull();
    expect((await requirePool().query("SELECT 1 FROM agent_memory_jobs WHERE owner_id=$1",[s.ownerId])).rowCount).toBe(0);
  });

  it("acceptance rolls back completely when the durable job cannot be saved", async () => {
    const s=scope();const p=await proposal(s,await source(s));const db=requirePool();
    await db.query(`CREATE OR REPLACE FUNCTION memory_test_fail_job() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.kind='memory_accepted' AND NEW.owner_id=TG_ARGV[0] THEN RAISE EXCEPTION 'injected outbox failure'; END IF; RETURN NEW; END $$`);
    // ownerId is generated by randomUUID above, never supplied by a user.
    await db.query(`CREATE TRIGGER memory_test_fail BEFORE INSERT ON agent_memory_jobs FOR EACH ROW EXECUTE FUNCTION memory_test_fail_job('${s.ownerId}')`);
    try{await expect(acceptMemory(s,{commandKey:"a",revisionId:p.revisionId})).rejects.toThrow("injected outbox failure");}
    finally{await db.query("DROP TRIGGER memory_test_fail ON agent_memory_jobs");}
    expect((await store().snapshot(s,["identity"])).memories).toEqual([]);
    expect(await acceptMemory(s,{commandKey:"a",revisionId:p.revisionId})).toMatchObject({status:"accepted"});
  });

  it("leases jobs once, fences expired workers, and supersedes old source targets", async () => {
    const s=scope();await source(s);const results=await Promise.all([store().claimJob(s,"a"),store().claimJob(s,"b")]);
    expect(results.filter(Boolean)).toHaveLength(1);const first=results.find(Boolean)!;
    await requirePool().query("UPDATE agent_memory_jobs SET lease_expires_at=now()-interval '1 second' WHERE slug=$1",[first.id]);
    const second=(await store().claimJob(s,"c"))!;expect(second.epoch).toBeGreaterThan(first.epoch);
    await expect(store().finishJob(first)).rejects.toThrow("MEMORY_JOB_INACTIVE");
    await source(s,"新版本");expect(await store().finishJob(second)).toBe("superseded");
  });

  it("a tombstone immediately hides dependent memory and can be followed by a new source revision", async () => {
    const s=scope();const origin=await source(s);const p=await proposal(s,origin);await acceptMemory(s,{commandKey:"a",revisionId:p.revisionId});
    await store().recordSource(s,{commandKey:"delete",sourceRef:origin.sourceRef,contentHash:null,contentRef:null});
    expect((await store().readSource(s,origin.sourceRef))?.deleted).toBe(true);
    expect((await store().snapshot(s,["identity"])).staleKeys).toEqual(["identity"]);
    const next=await source(s);expect(next.revisionId).not.toBe(origin.revisionId);
  });

  it("lists only this scope and purges its memory without removing a second owner's data", async () => {
    const s=scope();const other=scope();const a=await source(s);await source(other);
    const p=await proposal(s,a);await acceptMemory(s,{commandKey:"a",revisionId:p.revisionId});
    expect(await store().listSources(s)).toMatchObject([{sourceRef:a.sourceRef,revisionId:a.revisionId}]);
    const generation=await requirePool().query("SELECT collection_key FROM agent_memory_index_scopes WHERE owner_id=$1",[s.ownerId]);
    expect(generation.rowCount).toBe(1);const collectionKey=generation.rows[0].collection_key;
    const db=await requirePool().connect();
    try{await db.query("BEGIN");await store().purgeScopeInTransaction(db,s);await db.query("COMMIT");}finally{db.release();}
    expect(await store().listSources(s)).toEqual([]);expect(await store().listSources(other)).toHaveLength(1);
    expect((await store().snapshot(s,["identity"])).missingKeys).toEqual(["identity"]);
    for(const table of ['agent_memory_evidence','agent_memory_access','agent_memory_revisions','agent_memory_items','agent_memory_sources','agent_memory_source_revisions','agent_memory_events','agent_memory_index_projections','agent_memory_index_scopes']) {
      expect((await requirePool().query(`SELECT 1 FROM ${table} WHERE owner_id=$1`,[s.ownerId])).rowCount).toBe(0);
    }
    const jobs=await requirePool().query(`SELECT kind,target_key,target_revision,scope,collection_key,status
      FROM agent_memory_jobs WHERE owner_id=$1`,[s.ownerId]);
    expect(jobs.rows).toEqual([{kind:"scope_purged",target_key:"__scope__",target_revision:collectionKey,
      scope:s,collection_key:collectionKey,status:"queued"}]);
    expect((await requirePool().query(`SELECT 1 FROM agent_memory_jobs WHERE owner_id=$1
      AND kind IN ('source_changed','memory_accepted')`,[s.ownerId])).rowCount).toBe(0);
    expect((await requirePool().query(`SELECT kind FROM agent_memory_jobs WHERE owner_id=$1`,[other.ownerId])).rows)
      .toEqual([{kind:"source_changed"}]);
  });

  it("records before and after heads in the committed acceptance event", async () => {
    const s=scope();const a=await proposal(s,await source(s));await acceptMemory(s,{commandKey:"a",revisionId:a.revisionId});
    const rows=await requirePool().query("SELECT pre_revision,post_revision FROM agent_memory_events WHERE owner_id=$1 AND command_key='a'",[s.ownerId]);
    expect(rows.rows[0]).toEqual({pre_revision:null,post_revision:a.revisionId});
  });

  it("does not confirm a job whose lease expires while waiting for a source lock", async () => {
    const s=scope();await source(s);const lease=(await store().claimJob(s,"worker"))!;
    const db=await requirePool().connect();
    try {
      await db.query("BEGIN");await db.query("SELECT 1 FROM agent_memory_sources WHERE owner_id=$1 FOR UPDATE",[s.ownerId]);
      await requirePool().query("UPDATE agent_memory_jobs SET lease_expires_at=clock_timestamp()+interval '500 milliseconds' WHERE slug=$1",[lease.id]);
      const finishing=store().finishJob(lease);
      const result=finishing.then(value=>({value}),error=>({error}));
      await new Promise(resolve=>setTimeout(resolve,700));await db.query("COMMIT");
      expect(await result).toMatchObject({error:expect.objectContaining({message:"MEMORY_JOB_INACTIVE"})});
    }finally{await db.query("ROLLBACK");db.release();}
  });

  it("does not mark an accepted memory indexed after its underlying source changed", async () => {
    const s=scope();const a=await proposal(s,await source(s));await acceptMemory(s,{commandKey:"a",revisionId:a.revisionId});
    await store().finishJob((await store().claimJob(s,"worker"))!);
    const memoryJob=(await store().claimJob(s,"worker"))!;expect(memoryJob.kind).toBe("memory_accepted");
    await source(s,"来源已更新");expect(await store().finishJob(memoryJob)).toBe("superseded");
  });

  it("persists delayed retries and fences failed workers before the next claim", async () => {
    const s=scope();await source(s);const first=(await store().claimJob(s,"a"))!;
    await store().failJob(first,"index unavailable",new Date(Date.now()+60_000));
    expect(await store().claimJob(s,"b")).toBeNull();
    await expect(store().finishJob(first)).rejects.toThrow("MEMORY_JOB_INACTIVE");
    await requirePool().query("UPDATE agent_memory_jobs SET retry_at=now()-interval '1 second' WHERE slug=$1",[first.id]);
    const next=(await store().claimJob(s,"b"))!;expect(next.epoch).toBe(first.epoch+1);
    await store().failJob(next,"permanent bad reference",null);
    expect(await store().claimJob(s,"c")).toBeNull();
    const rows=await requirePool().query("SELECT status,last_error FROM agent_memory_jobs WHERE slug=$1",[first.id]);
    expect(rows.rows[0]).toEqual({status:"failed",last_error:"permanent bad reference"});
  });

  it("can enumerate every persisted scope of a book for authorized deletion", async () => {
    const s=scope();const branch={...s,branchKey:"alternate"};const other={...s,domainId:randomUUID()};
    await source(s);await source(branch);await source(other);
    const db=await requirePool().connect();
    try {
      await db.query("BEGIN");
      const scopes=await store().listScopes(s.ownerId,{domain:s.domain,domainId:s.domainId},db);
      expect(scopes.map(x=>x.branchKey).sort()).toEqual(["alternate","main"]);
      for(const entry of scopes) await store().purgeScopeInTransaction(db,entry);
      await db.query("COMMIT");
    }finally{db.release();}
    expect(await store().listScopes(s.ownerId)).toEqual([other]);
  });

  it("requires host acceptance provenance and preserves it in the durable event", async () => {
    const s=scope();const p=await proposal(s,await source(s));
    await expect(store().accept(s,{commandKey:"no-audit",revisionId:p.revisionId} as never)).rejects.toThrow();
    const audit={actorId:"reviewer-1",reason:"用户确认的人物身份",policyVersion:"book-review-v1",taskId:"review-task-1"};
    await store().accept(s,{commandKey:"audit",revisionId:p.revisionId,audit});
    const rows=await requirePool().query("SELECT audit FROM agent_memory_events WHERE owner_id=$1 AND command_key='audit'",[s.ownerId]);
    expect(rows.rows[0].audit).toEqual(audit);
  });

  it("rejects late writes using a deleted book's former owner binding", async () => {
    const s=scope();const origin=await source(s);const p=await proposal(s,origin);await acceptMemory(s,{commandKey:"a",revisionId:p.revisionId});await deleteBook(s.domainId);
    await expect(store().recordSource(s,{commandKey:"late",sourceRef:origin.sourceRef,contentHash:hash("late"),contentRef:"late/object"})).rejects.toThrow("MEMORY_SCOPE_NOT_FOUND");
    await expect(proposal(s,origin)).rejects.toThrow("MEMORY_SCOPE_NOT_FOUND");
    expect(await store().readSource(s,origin.sourceRef)).toBeNull();
    expect(await store().listSources(s)).toEqual([]);
    expect((await store().snapshot(s,["identity"])).memories).toEqual([]);
  });

  it("rolls back original book deletion when its memory cleanup fails", async () => {
    const s=scope();await source(s);
    await expect(deleteBook(s.domainId,async db=>{
      await store().purgeScopeInTransaction(db,s);throw new Error("cleanup failed");
    })).rejects.toThrow("cleanup failed");
    expect(await readBook(s.domainId)).not.toBeNull();expect(await store().listSources(s)).toHaveLength(1);
  });

  it("fences an in-flight writer that was waiting behind book deletion", async () => {
    const s=scope();await source(s);
    let enter!:()=>void;let release!:()=>void;
    const entered=new Promise<void>(resolve=>{enter=resolve;});const hold=new Promise<void>(resolve=>{release=resolve;});
    const deleting=deleteBook(s.domainId,async db=>{await store().purgeScopeInTransaction(db,s);enter();await hold;});
    await entered;
    const late=store().recordSource(s,{commandKey:"late",sourceRef:"new.md",contentHash:hash("late"),contentRef:"objects/late"})
      .then(value=>({value}),error=>({error}));
    release();await deleting;
    expect(await late).toMatchObject({error:expect.objectContaining({message:"MEMORY_SCOPE_NOT_FOUND"})});
    expect(await store().listScopes(s.ownerId)).toEqual([]);
  });

  it("replays an audit with omitted optional fields after a JSON round trip", async () => {
    const s=scope();const p=await proposal(s,await source(s));
    const input={commandKey:"round-trip",revisionId:p.revisionId,audit:{actorId:"host",reason:"accepted",policyVersion:"v1",taskId:undefined}};
    const before=await store().accept(s,input);
    expect(await store().accept(s,JSON.parse(JSON.stringify(input)))).toEqual(before);
  });
});
