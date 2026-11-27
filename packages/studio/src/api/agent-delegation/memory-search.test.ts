import { describe, expect, it, vi } from "vitest";
import type { AgentMemoryStore, MemoryReadSnapshot } from "@skoob/core/db";
import { createMemorySearch } from "./memory-search.js";

function fixture() {
  const snapshot = { digest: "view", entries: [{ revisionId: "one" }, { revisionId: "two" }] } as MemoryReadSnapshot;
  const store = {
    listReadProjections: vi.fn(async () => ({ collectionKey: "private-scope", projections: [
      { revisionId: "one", digest: "a", chunkIds: ["a1", "a2"] }, { revisionId: "two", digest: "b", chunkIds: ["b1"] },
    ] })),
    assertReadSnapshot: vi.fn(async () => {}),
    requestReadReindex: vi.fn(async () => {}),
    searchRead: vi.fn(async () => ({ snapshotDigest: "view", items: [], nextOffset: null })),
    rankedRead: vi.fn(async () => ({ snapshotDigest: "view", items: [{ brief: "PG authoritative text" }], nextOffset: null })),
  };
  const index = { upsert: vi.fn(), invalidate: vi.fn(), purge: vi.fn(), search: vi.fn(async () => ["b1", "a2", "a1"]) };
  return { snapshot, store, index, create: () => createMemorySearch(store as unknown as AgentMemoryStore, snapshot, index) };
}

describe("original book memory search", () => {
  it("uses only confirmed authorized chunks and rereads ranked IDs from PG, caching order for pages", async () => {
    const f = fixture(); const search = await f.create();
    expect(await search(" query ", 0)).toMatchObject({ retrieval: { mode: "hybrid", indexState: "ready" }, items: [{ brief: "PG authoritative text" }] });
    expect(f.index.search).toHaveBeenCalledWith("private-scope", ["a1", "a2", "b1"], "query", 60);
    expect(f.store.rankedRead).toHaveBeenCalledWith(f.snapshot, ["two", "one"], { offset: 0, limit: 10 });
    await search("query", 10);
    expect(f.index.search).toHaveBeenCalledTimes(1);
    expect(f.store.assertReadSnapshot).toHaveBeenCalledTimes(2);
    expect(f.store.rankedRead).toHaveBeenLastCalledWith(f.snapshot, ["two", "one"], { offset: 10, limit: 10 });
  });

  it("holds PG fallback for a partially indexed snapshot across later pages", async () => {
    const f = fixture();
    f.store.listReadProjections.mockResolvedValueOnce({ collectionKey: "private-scope", projections: [{ revisionId: "one", digest: "a", chunkIds: ["a1"] }] });
    const search = await f.create();
    expect(await search("query", 0)).toMatchObject({ retrieval: { mode: "pg", indexState: "pending", indexedRevisions: 1 } });
    await search("query", 10);
    expect(f.index.search).not.toHaveBeenCalled();
    expect(f.store.searchRead).toHaveBeenLastCalledWith(f.snapshot, "query", { offset: 10, limit: 10 });
  });

  it("reports unavailable retrieval and never trusts ungranted IDs", async () => {
    const f = fixture();
    f.index.search.mockResolvedValueOnce(["another-owner-private-chunk"]);
    const search = await f.create();
    expect(await search("query", 0)).toMatchObject({ retrieval: { mode: "pg", indexState: "unavailable" } });
    expect(f.store.rankedRead).not.toHaveBeenCalled();
    await search("query", 10);
    expect(f.index.search).toHaveBeenCalledTimes(1);
  });

  it("degrades stale views before querying and after a slow external search", async () => {
    const f = fixture(); const search = await f.create();
    f.store.assertReadSnapshot.mockRejectedValueOnce(new Error("MEMORY_READ_SNAPSHOT_STALE"));
    expect(await search("query", 0)).toMatchObject({ retrieval: { unavailable: true } });
    expect(f.index.search).not.toHaveBeenCalled();
    f.store.rankedRead.mockRejectedValueOnce(new Error("MEMORY_READ_SNAPSHOT_STALE"));
    expect(await search("query", 0)).toMatchObject({ retrieval: { unavailable: true } });
    expect(f.store.searchRead).not.toHaveBeenCalled();
  });

  it("keeps no-query directory reads in PG", async () => {
    const f = fixture(); const search = await f.create();
    expect(await search("", 0)).toMatchObject({ retrieval: { mode: "pg", indexState: "ready" } });
    expect(f.index.search).not.toHaveBeenCalled();
  });

  it("requests a durable rebuild when an external index is lost and reads PG in the meantime", async () => {
    const f = fixture();
    f.index.search.mockRejectedValueOnce(new Error("MEMORY_INDEX_INCOMPLETE"));
    const search = await f.create();
    expect(await search("query", 0)).toMatchObject({ retrieval: { mode: "pg", indexState: "unavailable" } });
    expect(f.store.requestReadReindex).toHaveBeenCalledExactlyOnceWith(f.snapshot);
    await search("query", 10);
    expect(f.store.requestReadReindex).toHaveBeenCalledTimes(1);
  });
});
