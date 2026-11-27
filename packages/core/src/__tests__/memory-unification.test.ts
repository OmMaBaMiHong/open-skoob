import { createHash, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import { saveBook } from "../db/book-store.js";
import { BookMemorySourceStore } from "../db/book-memory-source-store.js";
import { closePool, requirePool } from "../db/pool.js";
import { recallBookMemory, renderDerivedMemory, rankBookMemory } from "@skoob/memory/book-recall";
import { readOptionalMemory } from "@skoob/memory/optional-read";
import { retrieveNarrativeMemory } from "@skoob/memory/narrative-retrieval";
import type { MemoryScope } from "@skoob/memory/contracts";

afterAll(closePool);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const audit = { actorId: "unification-test", reason: "source summary", policyVersion: "test-v1" };
async function fixture() {
  const scope: MemoryScope = { ownerId: randomUUID(), domain: "book", domainId: randomUUID(), branchKey: "main" };
  await saveBook({ id: scope.domainId, title: "shared memory" }, scope.ownerId);
  return { scope, store: new AgentMemoryStore(requirePool()) };
}

describe("shared memory consumption", () => {
  it("recalls accepted tool summaries for chapter creation, keeps old knowledge and excludes future chapter evidence", async () => {
    const { scope, store } = await fixture();
    const revisions: string[] = [];
    for (const chapter of [1, 12]) {
      const text = `旧城 secret chapter ${chapter}`;
      const origin = await store.recordSource(scope, { commandKey: randomUUID(),
        sourceRef: `book-file:chapters/${String(chapter).padStart(4, "0")}.md`, contentHash: hash(text), contentRef: `object/${chapter}` });
      const proposal = await store.propose(scope, { commandKey: randomUUID(), logicalKey: `tool-summary-${chapter}`,
        kind: "summary", content: text, expectedRevision: null, audit,
        evidence: [{ type: "source", sourceRef: origin.sourceRef, revisionId: origin.revisionId, contentHash: origin.contentHash! }] });
      await store.accept(scope, { commandKey: randomUUID(), revisionId: proposal.revisionId, audit });
      revisions.push(proposal.revisionId);
    }
    await requirePool().query("UPDATE agent_memory_revisions SET created_at=now()-interval '5 years' WHERE slug=$1", [revisions[0]]);
    const load = vi.fn(async () => ({ facts: [], summaries: [], hooks: [], volumeSummariesMarkdown: "" }));
    const selected = await retrieveNarrativeMemory({ bookDir: `/books/${scope.domainId}`, chapterNumber: 8, goal: "secret" }, {
      load, openProjection: async () => null, projectionLocation: () => "unused",
      recallDerived: () => recallBookMemory(store, scope, { chapterNumber: 8, goal: "secret" }),
    });
    expect(selected.derived?.map(item => item.revisionId)).toEqual([revisions[0]]);
    expect(renderDerivedMemory(selected.derived!)).toContain(`memory:${revisions[0]}`);
    expect(selected.derived?.[0]?.brief).toContain("secret chapter 1");
  });

  it("uses freshness only as a small ranking weight without discarding relevant old memory", () => {
    const base = { logicalKey: "summary", kind: "summary" as const, contentHash: "hash", evidence: [], evidenceCount: 0, evidenceNextOffset: null };
    const old = { ...base, revisionId: "old", brief: "secret identity", createdAt: "2020-01-01T00:00:00Z" };
    const recent = { ...base, revisionId: "recent", brief: "weather", createdAt: "2026-09-28T00:00:00Z" };
    expect(rankBookMemory([recent, old], ["secret"], Date.parse(recent.createdAt))).toEqual([old, recent]);
    expect(rankBookMemory([old, recent], [], Date.parse(recent.createdAt))).toEqual([recent, old]);
  });

  it("commits sources without index jobs and reconciles those jobs once in background", async () => {
    const { scope, store } = await fixture();
    const sourceStore = new BookMemorySourceStore(store);
    const db = await requirePool().connect();
    const objects = new Map<string, Uint8Array>();
    const query = vi.spyOn(db, "query");
    try {
      await db.query("BEGIN");
      const saved = await sourceStore.putInTransaction(db, scope, "story/outline.md", new TextEncoder().encode("旧城"),
        async (path, bytes) => { objects.set(path, bytes); }, { deferIndex: true });
      await db.query("COMMIT");
      expect(objects.has(saved.contentRef!)).toBe(true);
      expect(query.mock.calls.some(([sql]) => /INSERT INTO agent_memory_jobs/iu.test(String(sql)))).toBe(false);
    } finally { query.mockRestore(); db.release(); }
    const count = async () => Number((await requirePool().query("SELECT count(*) n FROM agent_memory_jobs WHERE owner_id=$1", [scope.ownerId])).rows[0].n);
    expect(await count()).toBe(0);
    await store.reconcileSourceJobs(10_000);
    expect(await count()).toBe(1);
    await store.reconcileSourceJobs(10_000);
    expect(await count()).toBe(1);
  });

  it("returns optional fallback on timeout or failed IO while preserving explicit cancellation", async () => {
    await expect(readOptionalMemory(() => new Promise<string>(() => {}), "available context", { timeoutMs: 5 })).resolves.toBe("available context");
    await expect(readOptionalMemory(async () => { throw new Error("database unavailable"); }, [])).resolves.toEqual([]);
    const controller = new AbortController();
    const pending = readOptionalMemory(() => new Promise<string>(() => {}), "", { signal: controller.signal });
    controller.abort(new DOMException("cancelled", "AbortError"));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});
