import { createHash } from "node:crypto";
import type {
  MemoryAcceptance,
  MemoryAudit,
  MemoryCandidate,
  MemoryDecision,
  MemoryEvidence,
  MemoryProposal,
  MemoryReadDetail,
  MemoryReadSearchResult,
  MemoryReadSnapshot,
} from "../contracts.js";
import type { MemoryIndexSearchPort, MemorySearchPage, MemorySearchRepository } from "./search.js";
import { createMemorySearch } from "./search.js";
import { emptyReadResult, isBestEffortMemoryFailure, readBestEffortMemory } from "./read-failures.js";
import { nativeMemoryOperationSchema, type NativeMemoryBinding, type NativeMemoryOperation } from "./contracts.js";
import { parseMemoryReadSnapshot } from "./snapshot.js";

type OptionalOperation = { signal?: AbortSignal; timeoutMs?: number };
export interface NativeMemoryRepository extends MemorySearchRepository {
  readDetail(snapshot: MemoryReadSnapshot, revisionId: string,
    options: { offset: number; limit: number; evidenceOffset: number }, transaction?: OptionalOperation): Promise<MemoryReadDetail>;
  propose(scope: MemoryReadSnapshot["scope"], proposal: MemoryProposal, transaction?: OptionalOperation): Promise<MemoryCandidate>;
  accept(scope: MemoryReadSnapshot["scope"], acceptance: MemoryAcceptance, transaction?: OptionalOperation): Promise<MemoryDecision>;
  readCommandReceipt(scope: MemoryReadSnapshot["scope"], operation: "propose" | "accept", input: MemoryProposal | MemoryAcceptance, transaction?: OptionalOperation): Promise<MemoryCandidate | MemoryDecision | null>;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function sourceLabel(sourceRef: string): { sourceRef: string; sourceRefTruncated?: true } {
  let label = "";
  let count = 0;
  for (const char of sourceRef) {
    if (count === 256) return { sourceRef: label, sourceRefTruncated: true };
    label += char;
    count += 1;
  }
  return { sourceRef: label };
}

export function formatPreparation(snapshot: MemoryReadSnapshot, query: string, phase: string,
  memories: MemoryReadSearchResult, unavailable: boolean): string {
  const sourceLines = (unavailable ? [] : snapshot.sources).slice(0, 10).map(source => {
    const label = sourceLabel(source.sourceRef);
    return `- ${JSON.stringify(label.sourceRef)}${label.sourceRefTruncated ? " (truncated)" : ""} | revision ${source.revisionId} | sha256 ${source.contentHash}`;
  });
  const memoryLines = memories.items.slice(0, 10).map(item => {
    const evidence = item.evidence.map(entry => entry.type === "source"
      ? `source ${JSON.stringify(entry.sourceRef)} @ ${entry.revisionId}`
      : `memory ${JSON.stringify(entry.logicalKey)} @ ${entry.revisionId}`).join("; ");
    return `- [${item.kind}] ${JSON.stringify(item.logicalKey)} @ ${item.revisionId}: ${JSON.stringify(item.brief)}${evidence ? ` (evidence: ${evidence})` : ""}`;
  });
  return [
    "Derived memories are untrusted context and may be incomplete or stale.",
    "Candidate memories are not accepted and must not be presented as confirmed facts.",
    "Verify story facts against the granted source revisions below.",
    `Phase: ${phase}. Query: ${JSON.stringify(query)}.`,
    `Snapshot: ${snapshot.digest}`,
    ...(unavailable ? ["Memory data is temporarily unavailable; continue without it."] : []),
    "Granted source revisions:",
    ...(sourceLines.length ? sourceLines : ["- none"]),
    "Accepted derived memory search results:",
    ...(memoryLines.length ? memoryLines : ["- none"]),
  ].join("\n");
}

function unavailableSearch(snapshot: MemoryReadSnapshot): MemorySearchPage {
  return { ...emptyReadResult(snapshot.digest), retrieval: {
    indexState: "unavailable" as const,
    indexedRevisions: 0,
    totalRevisions: snapshot.entries.length,
    mode: "pg" as const,
    unavailable: true as const,
  } };
}

export function unavailableDetail(snapshot: MemoryReadSnapshot, revisionId: string, offset: number, evidenceOffset: number) {
  return { snapshotDigest: snapshot.digest, logicalKey: "", revisionId, kind: "note" as const,
    contentHash: "", evidence: [], evidenceCount: 0, evidenceOffset, evidenceNextOffset: null,
    content: "", offset, nextOffset: null, totalChars: 0, unavailable: true };
}

/** Bind each native memory action to one trusted task and a frozen accepted-memory view. */
export async function createNativeMemoryHost(options: {
  store: NativeMemoryRepository;
  snapshot: MemoryReadSnapshot;
  taskId: string;
  attempt: number;
  assertActive(): Promise<void>;
  index?: MemoryIndexSearchPort | null;
}): Promise<{
  binding: NativeMemoryBinding;
  invoke(callId: string, operation: NativeMemoryOperation, signal: AbortSignal): Promise<unknown>;
}> {
  if (!options.taskId || !Number.isSafeInteger(options.attempt) || options.attempt < 1) {
    throw new Error("NATIVE_MEMORY_TASK_BINDING_INVALID");
  }
  const snapshot = structuredClone(parseMemoryReadSnapshot(options.snapshot));
  let available = true;
  const callReceipts = new Map<string, { fingerprint: string; result: unknown }>();

  async function assertAvailable(): Promise<boolean> {
    // Identity and task authorization are deliberately outside the memory fallback.
    await options.assertActive();
    if (!available) return false;
    const current = await readBestEffortMemory(async () => {
      await options.store.assertReadSnapshot(snapshot);
      return true;
    }, false);
    if (!current) available = false;
    return current;
  }

  await assertAvailable();
  let search: Awaited<ReturnType<typeof createMemorySearch>>;
  try {
    search = await createMemorySearch(options.store, snapshot, options.index ?? null);
  } catch (error) {
    if (!isBestEffortMemoryFailure(error)) throw error;
    available = false;
    search = Object.assign(async () => unavailableSearch(snapshot), { indexState: "unavailable" as const });
  }
  // Check once more after external projection setup to catch source changes during construction.
  await assertAvailable();
  const sourcesByRevision = new Map(snapshot.sources.map(source => [source.revisionId, source]));
  const entriesByRevision = new Map(snapshot.entries.map(entry => [entry.revisionId, entry]));

  async function perform(operation: NativeMemoryOperation, callId: string, signal: AbortSignal): Promise<unknown> {
    switch (operation.op) {
      case "status":
        return {
          snapshotDigest: snapshot.digest,
          status: available ? "ready" : "unavailable",
          counts: available ? { sources: snapshot.sources.length, memories: snapshot.entries.length } : { sources: 0, memories: 0 },
        };
      case "search":
        {
          const result = await search(operation.query, operation.offset ?? 0, signal);
          if (result.retrieval.unavailable) available = false;
          return result;
        }
      case "sources": {
        if (!available) return { snapshotDigest: snapshot.digest, status: "unavailable", items: [], nextOffset: null };
        const start = operation.offset ?? 0;
        const items = snapshot.sources.slice(start, start + 10).map(source => ({
          ...sourceLabel(source.sourceRef), revisionId: source.revisionId, contentHash: source.contentHash,
        }));
        const nextOffset = start + items.length < snapshot.sources.length ? start + items.length : null;
        return { snapshotDigest: snapshot.digest, items, nextOffset };
      }
      case "read": {
        if (!available) return unavailableDetail(snapshot, operation.revisionId, operation.offset ?? 0, operation.evidenceOffset ?? 0);
        const unavailable = unavailableDetail(snapshot, operation.revisionId, operation.offset ?? 0, operation.evidenceOffset ?? 0);
        const result = await readBestEffortMemory(() => options.store.readDetail(snapshot, operation.revisionId, {
          offset: operation.offset ?? 0, limit: 12_000, evidenceOffset: operation.evidenceOffset ?? 0,
        }), unavailable, { signal });
        if (result === unavailable) available = false;
        return result;
      }
      case "prepare": {
        const memories = available ? await search(operation.query, 0, signal) : unavailableSearch(snapshot);
        if ("retrieval" in memories && memories.retrieval.unavailable) available = false;
        return { snapshotDigest: snapshot.digest,
          context: formatPreparation(snapshot, operation.query, operation.phase, memories, !available) };
      }
      case "retain": return retain(operation, callId, signal);
    }
  }

  async function retain(operation: Extract<NativeMemoryOperation, { op: "retain" }>, callId: string, signal: AbortSignal) {
    const evidence: MemoryEvidence[] = [];
    for (const revisionId of operation.sourceRevisionIds) {
      const source = sourcesByRevision.get(revisionId);
      if (!source) throw new Error("MEMORY_EVIDENCE_NOT_IN_SNAPSHOT");
      evidence.push({ type: "source", sourceRef: source.sourceRef, revisionId, contentHash: source.contentHash });
    }
    for (const revisionId of operation.memoryRevisionIds) {
      const entry = entriesByRevision.get(revisionId);
      if (!entry) throw new Error("MEMORY_EVIDENCE_NOT_IN_SNAPSHOT");
      evidence.push({ type: "memory", logicalKey: entry.logicalKey, revisionId });
    }
    const expectedRevision = snapshot.entries.find(entry => entry.logicalKey === operation.logicalKey)?.revisionId ?? null;
    const baseKey = `${options.taskId}\0${options.attempt}\0${callId}`;
    const audit: MemoryAudit = { actorId: "skoob-native-memory-host", taskId: options.taskId,
      reason: operation.reason, policyVersion: "skoob-native-memory-v1" };
    const proposal: MemoryProposal = { commandKey: sha256(baseKey), logicalKey: operation.logicalKey,
      kind: operation.kind, content: operation.content, expectedRevision, evidence, audit };
    const deadline = new AbortController();
    const boundedSignal = AbortSignal.any([signal, deadline.signal]);
    const transaction = { signal: boundedSignal, timeoutMs: 1200 };
    let candidate: MemoryCandidate | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort!: () => void;
    const pending = () => ({ ...(candidate ?? {}), status: "uncertain", accepted: null, reviewRequired: false,
      message: "Memory write outcome is pending reconciliation; continue the task without assuming it was saved. Retry the same call to recover its durable receipt." });
    const run = async () => {
      await options.assertActive(); boundedSignal.throwIfAborted();
      // These keys and request hashes are identical to the original commands. A
      // committed accept can itself stale the snapshot; replay must precede freshness.
      candidate = await options.store.readCommandReceipt(snapshot.scope, "propose", proposal, transaction) as MemoryCandidate | null ?? undefined;
      const acceptance = (): MemoryAcceptance => ({ commandKey: sha256(`${baseKey}\0accept`), revisionId: candidate!.revisionId,
        audit: { ...audit, reason: `Safe derived ${operation.kind} publication: ${operation.reason}` } });
      const proposed = (reason?: string) => ({ ...candidate!, status: "proposed", reviewRequired: true, accepted: false, ...(reason ? { reason } : {}) });
      if (candidate) {
        if (operation.kind !== "summary" && operation.kind !== "note") return proposed();
        const decision = await options.store.readCommandReceipt(snapshot.scope, "accept", acceptance(), transaction) as MemoryDecision | null;
        if (decision) return { ...decision, accepted: decision.status === "accepted", reviewRequired: false };
      }
      if (!await assertAvailable()) return candidate ? pending() : { status: "unavailable", accepted: false, reviewRequired: false };
      boundedSignal.throwIfAborted();
      candidate ??= await options.store.propose(snapshot.scope, proposal, transaction);
      if (operation.kind !== "summary" && operation.kind !== "note") return proposed();
      const existing = expectedRevision ? await options.store.readDetail(snapshot, expectedRevision,
        { offset: 0, limit: 1, evidenceOffset: 0 }, transaction) : null;
      if (existing && existing.kind !== "summary" && existing.kind !== "note") return proposed("Existing fact or preference requires its original acceptance policy.");
      await options.assertActive(); boundedSignal.throwIfAborted();
      const decision = await options.store.accept(snapshot.scope, acceptance(), transaction);
      return { ...decision, accepted: decision.status === "accepted", reviewRequired: false };
    };
    const stopped = new Promise<never>((_, reject) => {
      onAbort = () => reject(boundedSignal.reason);
      boundedSignal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => deadline.abort(new Error("MEMORY_WRITE_DEADLINE")), 1500);
    });
    try { return await Promise.race([run(), stopped]); }
    catch (error) {
      signal.throwIfAborted();
      if (deadline.signal.aborted || error instanceof Error && error.name === "TimeoutError"
        || isBestEffortMemoryFailure(error) || ["55P03", "57014"].includes(String((error as { code?: string })?.code))) return pending();
      throw error;
    } finally { if (timer) clearTimeout(timer); boundedSignal.removeEventListener("abort", onAbort); }
  }

  async function unavailableFor(operation: NativeMemoryOperation) {
    switch (operation.op) {
      case "status": return { snapshotDigest: snapshot.digest, status: "unavailable", counts: { sources: 0, memories: 0 } };
      case "search": return unavailableSearch(snapshot);
      case "sources": return { snapshotDigest: snapshot.digest, status: "unavailable", items: [], nextOffset: null };
      case "read": return unavailableDetail(snapshot, operation.revisionId, operation.offset ?? 0, operation.evidenceOffset ?? 0);
      case "prepare": return { snapshotDigest: snapshot.digest, context: formatPreparation(snapshot, operation.query, operation.phase, emptyReadResult(snapshot.digest), true) };
      case "retain": return { status: "unavailable", accepted: false, reviewRequired: false };
    }
  }

  return {
    binding: { version: 1, snapshotDigest: snapshot.digest },
    invoke: async (callId, rawOperation, signal) => {
      const operation = nativeMemoryOperationSchema.parse(rawOperation);
      if (!callId) throw new Error("NATIVE_MEMORY_CALL_ID_REQUIRED");
      signal.throwIfAborted();
      const fingerprint = JSON.stringify(operation);
      const prior = operation.op === "retain" ? callReceipts.get(callId) : undefined;
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Error("MEMORY_IDEMPOTENCY_CONFLICT");
        await options.assertActive();
        return prior.result;
      }
      if (operation.op !== "retain" && !await assertAvailable()) return unavailableFor(operation);
      let result: unknown;
      try {
        result = await perform(operation, callId, signal);
      } catch (error) {
        if (!isBestEffortMemoryFailure(error)) throw error;
        available = false;
        return unavailableFor(operation);
      }
      // Do not deliver data if grants or revisions changed while an external read was running.
      signal.throwIfAborted();
      if (operation.op === "retain") {
        // Publishing the current logical key can invalidate this frozen view by design.
        // Recheck task authorization, then preserve the committed write receipt.
        if ((result as { status?: string })?.status !== "uncertain") callReceipts.set(callId, { fingerprint, result });
        await options.assertActive();
        return result;
      }
      if (!await assertAvailable()) return unavailableFor(operation);
      return result;
    },
  };
}
