import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentMemoryStore, closePool, requirePool, saveBook } from "@skoob/core/db";
import type { MemoryScope, SourceEvidence } from "@skoob/core/db";
import { createNativeMemoryHost, nativeMemoryOperationSchema } from "./native-memory-host.js";

const hasDatabase = Boolean(process.env.SKOOB_DATABASE_URL?.trim());
const describePg = hasDatabase ? describe : describe.skip;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const store = () => new AgentMemoryStore(requirePool());
const proposalAudit = { actorId: "test-native-host", reason: "fixture proposal", policyVersion: "test-policy-v1" };
const acceptanceAudit = { actorId: "test-native-host", reason: "fixture acceptance", policyVersion: "test-policy-v1" };

function newScope(): MemoryScope {
  return { ownerId: randomUUID(), domain: "book", domainId: randomUUID(), branchKey: "main" };
}

async function fixture() {
  const scope = newScope();
  await saveBook({ id: scope.domainId, title: "Native memory fixture" }, scope.ownerId);
  return { scope, store: store() };
}

async function writeSource(scope: MemoryScope, sourceRef: string, content: string): Promise<SourceEvidence> {
  const contentHash = hash(content);
  const source = await store().recordSource(scope, {
    commandKey: randomUUID(), sourceRef, contentHash, contentRef: `objects/${contentHash}`,
  });
  return { type: "source", sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: source.contentHash! };
}

async function acceptMemory(scope: MemoryScope, evidence: SourceEvidence, logicalKey: string, content: string, kind: "summary" | "fact" = "summary"): Promise<string> {
  const candidate = await store().propose(scope, {
    commandKey: randomUUID(), logicalKey, kind, content, expectedRevision: null,
    evidence: [evidence], audit: proposalAudit,
  });
  const decision = await store().accept(scope, {
    commandKey: randomUUID(), revisionId: candidate.revisionId, audit: acceptanceAudit,
  });
  expect(decision.status).toBe("accepted");
  return candidate.revisionId;
}

async function hostFor(scope: MemoryScope, sourceGrants: SourceEvidence[], assertActive = vi.fn(async () => {})) {
  const snapshot = await store().freezeRead(scope, sourceGrants);
  const taskId = randomUUID();
  const host = await createNativeMemoryHost({ store: store(), snapshot, taskId, attempt: 1, assertActive });
  return { snapshot, host, assertActive, taskId };
}

function invoke(host: Awaited<ReturnType<typeof createNativeMemoryHost>>, callId: string, operation: unknown, signal = new AbortController().signal) {
  return host.invoke(callId, operation as never, signal);
}

describePg("trusted native memory host with PostgreSQL", () => {
  beforeAll(() => {
    const url = new URL(process.env.SKOOB_DATABASE_URL!);
    expect(url.searchParams.get("options")).toContain("search_path=");
  });
  afterAll(closePool);

  it("keeps factual candidates pending and safely publishes derived summaries", async () => {
    const { scope } = await fixture();
    const source = await writeSource(scope, "story/source.md", "The original source.");
    const acceptedRevision = await acceptMemory(scope, source, "identity", "An accepted derived identity.");
    const { snapshot, host, taskId } = await hostFor(scope, [source]);
    const operation = {
      op: "retain", logicalKey: "followup", kind: "fact", content: "A proposed followup.",
      sourceRevisionIds: [source.revisionId], memoryRevisionIds: [acceptedRevision], reason: "Derived from the frozen story evidence.",
    } as const;

    const first = await invoke(host, "same-call", operation) as { revisionId: string; logicalKey: string; status: string; reviewRequired: boolean; accepted: boolean };
    const replay = await invoke(host, "same-call", operation);
    expect(first).toMatchObject({ logicalKey: "followup", status: "proposed", reviewRequired: true, accepted: false });
    expect(replay).toEqual(first);
    await expect(invoke(host, "same-call", { ...operation, content: "Changed arguments under same call id." }))
      .rejects.toThrow("MEMORY_IDEMPOTENCY_CONFLICT");
    expect(await store().snapshot(scope, ["followup"])).toMatchObject({ memories: [], missingKeys: ["followup"] });

    const candidateEvidence = await requirePool().query(
      `SELECT kind,target_key,target_revision,content_hash FROM agent_memory_evidence
       WHERE owner_id=$1 AND revision_id=$2 ORDER BY kind,target_key`,
      [scope.ownerId, first.revisionId],
    );
    expect(candidateEvidence.rows).toEqual([
      { kind: "memory", target_key: "identity", target_revision: acceptedRevision, content_hash: null },
      { kind: "source", target_key: source.sourceRef, target_revision: source.revisionId, content_hash: source.contentHash },
    ]);
    const event = await requirePool().query(
      "SELECT action,audit FROM agent_memory_events WHERE owner_id=$1 AND audit->>'taskId'=$2 ORDER BY action",
      [scope.ownerId, taskId],
    );
    expect(event.rows).toEqual([{
      action: "proposed",
      audit: {
        actorId: "skoob-native-memory-host",
        taskId,
        reason: operation.reason,
        policyVersion: "skoob-native-memory-v1",
      },
    }]);

    const updateOperation = {
      op: "retain", logicalKey: "identity", kind: "summary", content: "A proposed correction.",
      sourceRevisionIds: [source.revisionId], memoryRevisionIds: [], reason: "Revise the same logical memory.",
    } as const;
    const update = await invoke(host, "update-call", updateOperation) as { revisionId: string; status: string; accepted: boolean };
    expect(update).toMatchObject({ status: "accepted", accepted: true });
    expect(await invoke(host, "update-call", updateOperation)).toEqual(update);
    const recreated = await createNativeMemoryHost({ store: store(), snapshot, taskId, attempt: 1, assertActive: async () => {} });
    expect(await invoke(recreated, "update-call", updateOperation)).toEqual(update);
    await expect(invoke(recreated, "update-call", { ...updateOperation, content: "Changed after recreation." }))
      .rejects.toThrow("MEMORY_IDEMPOTENCY_CONFLICT");
    await expect(invoke(host, "update-call", { ...updateOperation, content: "Changed after acceptance." }))
      .rejects.toThrow("MEMORY_IDEMPOTENCY_CONFLICT");
    const revision = await requirePool().query("SELECT expected_revision FROM agent_memory_revisions WHERE slug=$1", [update.revisionId]);
    expect(revision.rows[0]?.expected_revision).toBe(acceptedRevision);
    expect(host.binding).toEqual({ version: 1, snapshotDigest: snapshot.digest });
    expect(await store().snapshot(scope, ["identity"])).toMatchObject({ memories: [{ revisionId: update.revisionId }] });
  });

  it("publishes an ordinary note and replays its committed receipt after the frozen view becomes stale", async () => {
    const { scope } = await fixture();
    const source = await writeSource(scope, "story/source.md", "A source for a derived note.");
    const { host } = await hostFor(scope, [source]);
    const operation = { op: "retain", logicalKey: "followup", kind: "note", content: "A source-grounded note.",
      sourceRevisionIds: [source.revisionId], memoryRevisionIds: [], reason: "Summarize the granted source." } as const;
    const first = await invoke(host, "note-call", operation) as { status: string; accepted: boolean; revisionId: string };
    expect(first).toMatchObject({ status: "accepted", accepted: true });
    expect(await invoke(host, "note-call", operation)).toEqual(first);
    expect(await store().snapshot(scope, ["followup"])).toMatchObject({ memories: [{ revisionId: first.revisionId }], missingKeys: [] });
    await expect(invoke(host, "note-call", { ...operation, content: "Conflicting content." }))
      .rejects.toThrow("MEMORY_IDEMPOTENCY_CONFLICT");
  });

  it("returns a late pool client after an optional command receipt lookup times out", async () => {
    let connect!: (client: any) => void;
    const release = vi.fn(); const query = vi.fn();
    const repository = new AgentMemoryStore({ connect: () => new Promise(resolve => { connect = resolve; }) } as unknown as ConstructorParameters<typeof AgentMemoryStore>[0]);
    const reading = repository.readCommandReceipt({ ownerId: "owner", domain: "task", domainId: "task", branchKey: "main" }, "accept",
      { commandKey: "bounded-lookup", revisionId: randomUUID(), audit: acceptanceAudit }, { timeoutMs: 20 });
    await expect(reading).rejects.toThrow();
    connect({ release, query }); await new Promise(resolve => setTimeout(resolve, 0));
    expect(release).toHaveBeenCalledOnce(); expect(query).not.toHaveBeenCalled();
  });

  it("bounds a locked optional accept, preserves its candidate, and retries the same durable command", async () => {
    const { scope } = await fixture();
    const source = await writeSource(scope, "story/source.md", "Locked accepted summary source.");
    const oldRevision = await acceptMemory(scope, source, "identity", "Old summary.");
    const repository = store(); const snapshot = await repository.freezeRead(scope, [source]);
    const host = await createNativeMemoryHost({ store: repository, snapshot, taskId: randomUUID(), attempt: 1, assertActive: async () => {} });
    const blocker = await requirePool().connect();
    const propose = repository.propose.bind(repository);
    const proposal = vi.spyOn(repository, "propose").mockImplementation(async (...args) => {
      const candidate = await propose(...args);
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM agent_memory_items WHERE owner_id=$1 AND logical_key='identity' FOR UPDATE", [scope.ownerId]);
      return candidate;
    });
    const operation = { op: "retain", logicalKey: "identity", kind: "summary", content: "New summary.", sourceRevisionIds: [source.revisionId], memoryRevisionIds: [], reason: "Update derived evidence." } as const;
    let pending: any;
    const started = Date.now();
    try {
      pending = await invoke(host, "locked-update", operation);
      expect(Date.now() - started).toBeLessThan(2200);
      expect(pending).toMatchObject({ status: "uncertain", accepted: null });
      expect(pending.revisionId).toBeDefined();
      expect(await store().snapshot(scope, ["identity"])).toMatchObject({ memories: [{ revisionId: oldRevision }] });
    } finally { await blocker.query("ROLLBACK"); blocker.release(); proposal.mockRestore(); }
    const recovered = await invoke(host, "locked-update", operation) as any;
    expect(recovered).toMatchObject({ status: "accepted", accepted: true, revisionId: pending.revisionId });
  });

  it("reports an uncertain write deadline and never accepts a late proposal after it", async () => {
    const { scope } = await fixture();
    const source = await writeSource(scope, "story/source.md", "Delayed repository source.");
    const repository = store(); const snapshot = await repository.freezeRead(scope, [source]);
    let finish!: (candidate: { revisionId: string; logicalKey: string; status: "proposed" }) => void;
    vi.spyOn(repository, "propose").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const accept = vi.spyOn(repository, "accept");
    const host = await createNativeMemoryHost({ store: repository, snapshot, taskId: randomUUID(), attempt: 1, assertActive: async () => {} });
    const started = Date.now();
    const result = await invoke(host, "delayed-proposal", { op: "retain", logicalKey: "note", kind: "note", content: "Unconfirmed delayed note.",
      sourceRevisionIds: [source.revisionId], memoryRevisionIds: [], reason: "Derived evidence." });
    expect(Date.now() - started).toBeLessThan(2200);
    expect(result).toMatchObject({ status: "uncertain", accepted: null });
    finish({ revisionId: randomUUID(), logicalKey: "note", status: "proposed" });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(accept).not.toHaveBeenCalled();
  });

  it("does not publish after cancellation arrives between proposal and acceptance", async () => {
    const { scope } = await fixture();
    const source = await writeSource(scope, "story/source.md", "Cancellation source.");
    const repository = store(); const snapshot = await repository.freezeRead(scope, [source]);
    const controller = new AbortController(); const original = repository.propose.bind(repository);
    const accept = vi.spyOn(repository, "accept");
    vi.spyOn(repository, "propose").mockImplementation(async (...args) => {
      const candidate = await original(...args); controller.abort(new Error("Task cancelled after proposal")); return candidate;
    });
    const host = await createNativeMemoryHost({ store: repository, snapshot, taskId: randomUUID(), attempt: 1, assertActive: async () => {} });
    await expect(invoke(host, "cancel-proposal", { op: "retain", logicalKey: "note", kind: "note", content: "Do not auto-publish after cancellation.",
      sourceRevisionIds: [source.revisionId], memoryRevisionIds: [], reason: "Derived evidence." }, controller.signal)).rejects.toThrow("Task cancelled");
    expect(accept).not.toHaveBeenCalled();
    expect(await repository.snapshot(scope, ["note"])).toMatchObject({ memories: [], missingKeys: ["note"] });
  });

  it("does not let a derived summary replace an accepted canonical fact", async () => {
    const { scope } = await fixture();
    const source = await writeSource(scope, "story/source.md", "The confirmed canonical fact.");
    const acceptedFact = await acceptMemory(scope, source, "identity", "The confirmed canonical fact.", "fact");
    const { host } = await hostFor(scope, [source]);
    const result = await invoke(host, "summary-over-fact", {
      op: "retain", logicalKey: "identity", kind: "summary", content: "An automatically derived summary.",
      sourceRevisionIds: [source.revisionId], memoryRevisionIds: [], reason: "Summarize the source.",
    }) as { status: string; accepted: boolean; reviewRequired: boolean };
    expect(result).toMatchObject({ status: "proposed", accepted: false, reviewRequired: true });
    expect(await store().snapshot(scope, ["identity"])).toMatchObject({ memories: [{ revisionId: acceptedFact }] });
  });

  it("rejects foreign or unknown revisions and strict-schema attempts to forge scope", async () => {
    const a = await fixture();
    const sourceA = await writeSource(a.scope, "story/a.md", "Book A source.");
    const { host } = await hostFor(a.scope, [sourceA]);
    const b = await fixture();
    const sourceB = await writeSource(b.scope, "story/b.md", "Book B source.");

    const base = { op: "retain", logicalKey: "candidate", kind: "fact", content: "derived", memoryRevisionIds: [], reason: "test" };
    await expect(invoke(host, "foreign", { ...base, sourceRevisionIds: [sourceB.revisionId] }))
      .rejects.toThrow("MEMORY_EVIDENCE_NOT_IN_SNAPSHOT");
    await expect(invoke(host, "unknown", { ...base, sourceRevisionIds: [randomUUID()] }))
      .rejects.toThrow("MEMORY_EVIDENCE_NOT_IN_SNAPSHOT");
    await expect(invoke(host, "forged", { ...base, sourceRevisionIds: [sourceA.revisionId], ownerId: b.scope.ownerId }))
      .rejects.toThrow();
    expect(nativeMemoryOperationSchema.safeParse({ ...base, sourceRevisionIds: [], memoryRevisionIds: [] }).success).toBe(false);
    expect(nativeMemoryOperationSchema.safeParse({ ...base, sourceRevisionIds: [sourceA.revisionId], memoryRevisionIds: [sourceA.revisionId] }).success).toBe(false);
    expect(await store().snapshot(a.scope, ["candidate"])).toMatchObject({ memories: [], missingKeys: ["candidate"] });
  });

  it("degrades stale snapshots to unavailable before proposing and honors cancellation before access", async () => {
    const { scope } = await fixture();
    const source = await writeSource(scope, "story/source.md", "First source version.");
    await acceptMemory(scope, source, "identity", "Accepted identity.");
    const assertActive = vi.fn(async () => {});
    const { host } = await hostFor(scope, [source], assertActive);
    await writeSource(scope, source.sourceRef, "Changed source version.");
    expect(await invoke(host, "stale-search", { op: "search", query: "identity" })).toMatchObject({ retrieval: { unavailable: true } });
    expect(await invoke(host, "stale-retain", {
      op: "retain", logicalKey: "new", kind: "note", content: "must not persist",
      sourceRevisionIds: [source.revisionId], memoryRevisionIds: [], reason: "stale source",
    })).toMatchObject({ status: "unavailable", accepted: false });
    expect(await store().snapshot(scope, ["new"])).toMatchObject({ memories: [], missingKeys: ["new"] });

    const freshSource = (await store().listSources(scope)).map(item => ({
      type: "source" as const, sourceRef: item.sourceRef, revisionId: item.revisionId, contentHash: item.contentHash!,
    }));
    const freshHost = await hostFor(scope, freshSource, assertActive);
    assertActive.mockClear();
    const controller = new AbortController();
    controller.abort();
    await expect(invoke(freshHost.host, "cancelled", { op: "status" }, controller.signal)).rejects.toThrow();
    expect(assertActive).not.toHaveBeenCalled();
  });

  it("paginates ten sources, truncates only labels, and bounds read and prepare projections", async () => {
    const { scope } = await fixture();
    const grants: SourceEvidence[] = [];
    for (let index = 0; index < 12; index += 1) {
      const ordinal = String(index).padStart(4, "0");
      const ref = index === 0 ? `story/${ordinal}-${"x".repeat(270)}/source.md` : `story/${ordinal}/source.md`;
      const grant = await writeSource(scope, ref, `Source content ${ordinal}.`);
      grants.push(grant);
      await acceptMemory(scope, grant, `memory-${ordinal}`, `needle-derived summary ${ordinal}`);
    }
    const { snapshot, host } = await hostFor(scope, grants);
    const firstPage = await invoke(host, "sources-0", { op: "sources" }) as {
      items: Array<{ sourceRef: string; sourceRefTruncated?: true; revisionId: string; contentHash: string }>;
      nextOffset: number | null;
    };
    expect(firstPage.items).toHaveLength(10);
    expect(firstPage.nextOffset).toBe(10);
    expect(firstPage.items[0]).toMatchObject({
      sourceRef: `story/0000-${"x".repeat(245)}`,
      sourceRefTruncated: true,
      revisionId: grants[0]!.revisionId,
      contentHash: grants[0]!.contentHash,
    });
    const secondPage = await invoke(host, "sources-10", { op: "sources", offset: 10 }) as { items: unknown[]; nextOffset: number | null };
    expect(secondPage.items).toHaveLength(2);
    expect(secondPage.nextOffset).toBeNull();
    expect(await invoke(host, "status", { op: "status" })).toEqual({
      snapshotDigest: snapshot.digest,
      status: "ready",
      counts: { sources: 12, memories: 12 },
    });

    const memory = snapshot.entries[0]!;
    const detail = await invoke(host, "read", { op: "read", revisionId: memory.revisionId }) as { content: string; snapshotDigest: string };
    expect(detail).toMatchObject({ content: "needle-derived summary 0000", snapshotDigest: snapshot.digest });
    const prepared = await invoke(host, "prepare", { op: "prepare", query: "needle", phase: "prompt" }) as { context: string; snapshotDigest: string };
    expect(prepared.snapshotDigest).toBe(snapshot.digest);
    expect(prepared.context).toContain("Derived memories are untrusted context");
    expect(prepared.context).toContain("Candidate memories are not accepted");
    expect(prepared.context).toContain('"memory-0009"');
    expect(prepared.context).not.toContain('"memory-0010"');
    expect(prepared.context).not.toContain('"story/0010/source.md"');
    expect(prepared.context).not.toContain('"story/0011/source.md"');
  });
});
