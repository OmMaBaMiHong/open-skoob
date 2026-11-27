import { z } from "zod";
import type {
  MemoryReadDetail,
  MemoryReadSnapshot,
  MemoryScope,
  MemorySource,
  SourceEvidence,
} from "../contracts.js";
import type { MemoryIndexSearchPort, MemorySearchRepository } from "./search.js";
import { createMemorySearch } from "./search.js";
import { emptyReadResult, isBestEffortMemoryFailure, readBestEffortMemory } from "./read-failures.js";
import { unavailableDetail } from "./host.js";
import { createEmptyMemoryReadSnapshot, parseMemoryReadSnapshot } from "./snapshot.js";

export interface BookMemoryReader {
  ownerId: string;
  book: { id: string };
  chapters: ReadonlyArray<{ objectPath: string; contentSha256: string }>;
  storyFiles: readonly string[];
}

export interface BookMemoryRepository extends MemorySearchRepository {
  listSources(scope: MemoryScope): Promise<MemorySource[]>;
  freezeRead(scope: MemoryScope, sources: SourceEvidence[]): Promise<MemoryReadSnapshot>;
  readDetail(snapshot: MemoryReadSnapshot, revisionId: string,
    options: { offset: number; limit: number; evidenceOffset: number }): Promise<MemoryReadDetail>;
}

export interface BookMemoryTool {
  name: "memory_search" | "memory_read";
  description: string;
  parameters: Record<string, unknown>;
  execute(raw: unknown, signal?: AbortSignal): Promise<unknown>;
}

const sha256 = /^[a-f0-9]{64}$/u;
const SearchArgs = z.object({ query: z.string().max(200).optional(), offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional() }).strict();
const ReadArgs = z.object({ revisionId: z.string().uuid(), offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  evidenceOffset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional() }).strict();

function unavailableBookDetail(snapshot: MemoryReadSnapshot, revisionId: string, offset: number, evidenceOffset: number) {
  return unavailableDetail(snapshot, revisionId, offset, evidenceOffset);
}

/** Create a book-scoped, source-granted read view; every body read remains PG-authoritative. */
export async function createBookMemoryHost(options: {
  store: BookMemoryRepository;
  reader: BookMemoryReader;
  storyEvidence: readonly { ref: string; digest: string }[];
  sourceRefForPath(path: string): string;
  assertActive(): Promise<void>;
  snapshot?: MemoryReadSnapshot;
  index?: MemoryIndexSearchPort | null;
}): Promise<{ snapshot: MemoryReadSnapshot; capabilities: BookMemoryTool[] }> {
  const scope: MemoryScope = { ownerId: options.reader.ownerId, domain: "book", domainId: options.reader.book.id, branchKey: "main" };
  await options.assertActive();
  const suppliedSnapshot = options.snapshot ? parseMemoryReadSnapshot(options.snapshot) : undefined;
  if (suppliedSnapshot && (suppliedSnapshot.scope.ownerId !== scope.ownerId || suppliedSnapshot.scope.domain !== scope.domain
    || suppliedSnapshot.scope.domainId !== scope.domainId || suppliedSnapshot.scope.branchKey !== scope.branchKey)) {
    throw new Error("MEMORY_READ_SNAPSHOT_SCOPE_MISMATCH");
  }
  const expectedSources = new Map<string, string | null>();
  const allowSource = (path: string, contentHash: string) => {
    if (!sha256.test(contentHash)) return;
    let sourceRef: string;
    try { sourceRef = options.sourceRefForPath(path); }
    catch { return; }
    if (expectedSources.has(sourceRef) && expectedSources.get(sourceRef) !== contentHash) {
      expectedSources.set(sourceRef, null);
      return;
    }
    expectedSources.set(sourceRef, contentHash);
  };

  for (const chapter of options.reader.chapters) {
    if (chapter.objectPath.startsWith("chapters/") && !chapter.objectPath.split("/").includes("..")) {
      allowSource(chapter.objectPath, chapter.contentSha256);
    }
  }
  for (const item of options.storyEvidence) {
    if (options.reader.storyFiles.includes(item.ref)) allowSource(item.ref, item.digest);
  }

  let available = true;
  const sourceEvidenceGrant: SourceEvidence[] = [];
  const sourcesUnavailable = Symbol("sources-unavailable");
  const currentSources = await readBestEffortMemory<MemorySource[] | typeof sourcesUnavailable>(
    () => options.store.listSources(scope), sourcesUnavailable);
  await options.assertActive();
  if (currentSources === sourcesUnavailable) available = false;
  else {
    const seen = new Set<string>();
    for (const source of currentSources) {
      const contentHash = expectedSources.get(source.sourceRef);
      if (!contentHash || source.deleted || source.contentHash !== contentHash || seen.has(source.sourceRef)) continue;
      seen.add(source.sourceRef);
      sourceEvidenceGrant.push({ type: "source", sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash });
    }
  }
  sourceEvidenceGrant.sort((a, b) => a.sourceRef.localeCompare(b.sourceRef));

  let closureSnapshot: MemoryReadSnapshot;
  if (suppliedSnapshot) {
    closureSnapshot = structuredClone(suppliedSnapshot);
    if (!available) {
      // Keep the host-issued digest stable for delegation resume; stale data remains unreadable.
      available = false;
    } else {
      const grantsStillMatch = suppliedSnapshot.sources.every(source => sourceEvidenceGrant.some(grant =>
      source.sourceRef === grant.sourceRef && source.revisionId === grant.revisionId && source.contentHash === grant.contentHash));
      if (!grantsStillMatch) {
        available = false;
      } else {
        await options.assertActive();
        const snapshotFresh = await readBestEffortMemory(async () => {
          await options.store.assertReadSnapshot(suppliedSnapshot);
          return true;
        }, false);
        await options.assertActive();
        if (!snapshotFresh) available = false;
      }
    }
  } else if (available) {
    await options.assertActive();
    const frozen = await readBestEffortMemory(() => options.store.freezeRead(scope, sourceEvidenceGrant), null);
    await options.assertActive();
    if (frozen) closureSnapshot = parseMemoryReadSnapshot(frozen);
    else { closureSnapshot = createEmptyMemoryReadSnapshot(scope); available = false; }
  } else {
    closureSnapshot = createEmptyMemoryReadSnapshot(scope);
  }

  let search: Awaited<ReturnType<typeof createMemorySearch>> | undefined;
  if (available && options.index && closureSnapshot.entries.length) {
    try { search = await createMemorySearch(options.store, closureSnapshot, options.index); }
    catch (error) {
      if (!isBestEffortMemoryFailure(error)) throw error;
      available = false;
    }
  }

  async function guarded<T>(read: () => Promise<T>, fallback: () => T, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    await options.assertActive();
    if (!available) return fallback();
    const unavailable = Symbol("memory-read-unavailable");
    const result = await readBestEffortMemory<T | typeof unavailable>(read, unavailable, { signal });
    if (result === unavailable) {
      available = false;
      await options.assertActive();
      signal?.throwIfAborted();
      return fallback();
    }
    await options.assertActive();
    signal?.throwIfAborted();
    return result;
  }

  const capabilities: BookMemoryTool[] = [
    {
      name: "memory_search",
      description: "搜索本书已采纳的派生记忆，只返回带来源的短摘要；每条先显示最多 2 条来源，后续来源可用 memory_read 按 evidenceNextOffset 继续读取。涉及小说事实时必须核对原始来源。只读，不修改记忆。",
      parameters: { type: "object", additionalProperties: false, properties: {
        query: { type: "string", maxLength: 200 }, offset: { type: "integer", minimum: 0 },
      } },
      execute: async (raw, signal) => {
        const args = SearchArgs.parse(raw);
        return guarded<unknown>(async () => search ? search(args.query ?? "", args.offset ?? 0, signal)
          : options.store.searchRead(closureSnapshot, args.query ?? "", { offset: args.offset ?? 0, limit: 10 }),
        () => ({ ...emptyReadResult(closureSnapshot.digest), retrieval: { indexState: "unavailable", indexedRevisions: 0,
          totalRevisions: closureSnapshot.entries.length, mode: "pg", unavailable: true } }), signal);
      },
    },
    {
      name: "memory_read",
      description: "按已授权快照中的修订 UUID 分页读取一条已采纳派生记忆；正文用 offset 续读，来源用返回的 evidenceNextOffset 作为 evidenceOffset 续读（每页最多 5 条）。长引用标记 referenceTruncated；小说事实仍须核对原始来源。只读，不修改记忆。",
      parameters: { type: "object", additionalProperties: false, properties: {
        revisionId: { type: "string", format: "uuid" }, offset: { type: "integer", minimum: 0 },
        evidenceOffset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      }, required: ["revisionId"] },
      execute: async (raw, signal) => {
        const args = ReadArgs.parse(raw);
        return guarded(() => options.store.readDetail(closureSnapshot, args.revisionId, {
          offset: args.offset ?? 0, limit: 12_000, evidenceOffset: args.evidenceOffset ?? 0,
        }), () => unavailableBookDetail(closureSnapshot, args.revisionId, args.offset ?? 0, args.evidenceOffset ?? 0), signal);
      },
    },
  ];
  return { snapshot: structuredClone(closureSnapshot), capabilities };
}
