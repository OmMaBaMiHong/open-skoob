import type { MemoryReadProjections, MemoryReadSearchResult, MemoryReadSnapshot } from "../contracts.js";
import { emptyReadResult, isBestEffortMemoryFailure, readBestEffortMemory } from "./read-failures.js";
import { readOptionalMemory } from "../optional-read.js";

export interface MemoryIndexSearchPort {
  search(collectionKey: string, chunkIds: string[], query: string, limit: number): Promise<string[]>;
}

export interface MemorySearchRepository {
  assertReadSnapshot(snapshot: MemoryReadSnapshot): Promise<void>;
  listReadProjections(snapshot: MemoryReadSnapshot): Promise<MemoryReadProjections>;
  requestReadReindex(snapshot: MemoryReadSnapshot): Promise<void>;
  searchRead(snapshot: MemoryReadSnapshot, query: string, options: { offset: number; limit: number }): Promise<MemoryReadSearchResult>;
  rankedRead(snapshot: MemoryReadSnapshot, revisions: readonly string[], options: { offset: number; limit: number }): Promise<MemoryReadSearchResult>;
}

export interface MemorySearchPage extends MemoryReadSearchResult {
  retrieval: {
    indexState: "disabled" | "pending" | "ready" | "unavailable";
    indexedRevisions: number;
    totalRevisions: number;
    mode: "pg" | "hybrid";
    unavailable?: true;
    resultLimit?: number;
    truncated?: boolean;
  };
}

/** Rank with the existing graph/vector index, then reread all displayed text from PG. */
export async function createMemorySearch(
  store: MemorySearchRepository,
  snapshot: MemoryReadSnapshot,
  index: MemoryIndexSearchPort | null,
) {
  let ready: MemoryReadProjections | null = null;
  let indexUnavailable = false;
  if (index) {
    ready = await readBestEffortMemory(() => store.listReadProjections(snapshot), null);
    indexUnavailable = ready === null;
  }
  const indexedRevisions = ready?.projections.length ?? 0;
  const indexState: MemorySearchPage["retrieval"]["indexState"] = !index ? "disabled" : indexUnavailable ? "unavailable"
    : indexedRevisions === snapshot.entries.length ? "ready" : "pending";
  const chunkRevisions = new Map(ready?.projections.flatMap(projection =>
    projection.chunkIds.map(id => [id, projection.revisionId] as const)) ?? []);
  const resultLimit = 60;
  const queries = new Map<string, Promise<{ revisions: string[]; truncated: boolean } | null>>();
  const search = async (rawQuery: string, offset: number, signal?: AbortSignal): Promise<MemorySearchPage> => {
    signal?.throwIfAborted();
    const query = rawQuery.trim();
    const status: MemorySearchPage["retrieval"] = { indexState, indexedRevisions, totalRevisions: snapshot.entries.length, mode: "pg" };
    if (!query || !index || !ready || indexState !== "ready") {
      const result = await readBestEffortMemory(() => store.searchRead(snapshot, query, { offset, limit: 10 }), null, { signal });
      signal?.throwIfAborted();
      return result
        ? { ...result, retrieval: { ...status, mode: "pg" } }
        : { ...emptyReadResult(snapshot.digest), retrieval: { ...status, indexState: "unavailable", mode: "pg", unavailable: true } };
    }
    const snapshotFresh = await readBestEffortMemory(async () => {
      await store.assertReadSnapshot(snapshot);
      return true;
    }, false, { signal });
    if (!snapshotFresh) {
      return { ...emptyReadResult(snapshot.digest), retrieval: { ...status, indexState: "unavailable", mode: "pg", unavailable: true } };
    }
    let pending = queries.get(query);
    if (!pending) {
      pending = readOptionalMemory(async () => {
        try {
          return { ids: await index.search(ready!.collectionKey, [...chunkRevisions.keys()], query, resultLimit) };
        } catch (error) {
          if (error instanceof Error && error.message === "MEMORY_INDEX_INCOMPLETE") return { incomplete: true as const };
          throw error;
        }
      }, null, { signal }).then(async result => {
        if (!result || "incomplete" in result) {
          if (result && "incomplete" in result) {
            try {
              await store.requestReadReindex(snapshot);
            } catch (reindexError) {
              if (!isBestEffortMemoryFailure(reindexError)) throw reindexError;
            }
          }
          return null;
        }
        const { ids } = result;
        if (ids.some(id => !chunkRevisions.has(id))) return null;
        return { revisions: [...new Set(ids.map(id => chunkRevisions.get(id)!))], truncated: ids.length >= resultLimit };
      });
      queries.set(query, pending);
    }
    let ranked: { revisions: string[]; truncated: boolean } | null;
    try { ranked = await pending; }
    catch (error) {
      if (error instanceof Error && error.name === "AbortError") queries.delete(query);
      throw error;
    }
    signal?.throwIfAborted();
    if (!ranked) {
      const result = await readBestEffortMemory(() => store.searchRead(snapshot, query, { offset, limit: 10 }), null, { signal });
      signal?.throwIfAborted();
      return result
        ? { ...result, retrieval: { ...status, indexState: "unavailable", mode: "pg" } }
        : { ...emptyReadResult(snapshot.digest), retrieval: { ...status, indexState: "unavailable", mode: "pg", unavailable: true } };
    }
    const result = await readBestEffortMemory(() => store.rankedRead(snapshot, ranked.revisions, { offset, limit: 10 }), null, { signal });
    signal?.throwIfAborted();
    return result
      ? { ...result, retrieval: { ...status, mode: "hybrid", resultLimit, truncated: ranked.truncated } }
      : { ...emptyReadResult(snapshot.digest), retrieval: { ...status, indexState: "unavailable", mode: "pg", unavailable: true } };
  };
  // 调用方可在发查询前知道索引是否就绪（未就绪时不必拿整句去 PG 子串空跑）。
  return Object.assign(search, { indexState });
}
