import { describe, expect, it, vi } from "vitest";
import type { Driver } from "neo4j-driver";
import {
  memoryProjectionDigest,
  TianwangNeo4jMemoryStore,
} from "./neo4j-memory-store.js";
import type { TianwangMemoryProjection } from "../../retrieval.js";

function projection(): TianwangMemoryProjection {
  const body = {
    collectionKey: "memory-scope",
    revisionId: "revision-1",
    contentHash: "a".repeat(64),
    compilerVersion: "memory-projection-v1",
    chunks: [{ id: "host-id-0", title: "Title", text: "Memory text", chunkIndex: 0 }],
  };
  return { ...body, digest: memoryProjectionDigest(body) };
}

function createSearchDriver() {
  const statements: Array<{ readonly query: string; readonly parameters: unknown }> = [];
  const session = {
    run: vi.fn(async (query: string, parameters: unknown) => {
      statements.push({ query, parameters });
      if (query.includes("readyCount")) return { records: [{ get: () => 2 }] };
      return { records: [{ get: () => false }] };
    }),
    close: vi.fn(async () => undefined),
    executeWrite: vi.fn(async () => undefined),
  };
  const driver = {
    session: vi.fn(() => session),
    executeQuery: vi.fn(async (query: string, parameters: unknown) => {
      statements.push({ query, parameters });
      return { records: [] };
    }),
  } as unknown as Driver;
  return { driver, session, statements };
}

describe("TianwangNeo4jMemoryStore", () => {
  it("computes the same digest regardless of object property insertion order", () => {
    const body = projection();
    expect(memoryProjectionDigest({
      chunks: body.chunks,
      compilerVersion: body.compilerVersion,
      contentHash: body.contentHash,
      revisionId: body.revisionId,
      collectionKey: body.collectionKey,
    })).toBe(body.digest);
  });

  it("denies an empty allowlist without embedding or querying Neo4j", async () => {
    const { driver } = createSearchDriver();
    const embed = vi.fn(async () => [[1, 0, 0, 0]]);
    const store = new TianwangNeo4jMemoryStore({
      driver,
      embedder: { modelId: "test", dimensions: 4, embed },
      reranker: { modelId: "test", rerank: async () => [] },
    });

    await expect(store.search("memory-scope", [], "memory text", 5)).resolves.toEqual([]);
    expect(embed).not.toHaveBeenCalled();
    expect(driver.session).not.toHaveBeenCalled();
    expect(driver.executeQuery).not.toHaveBeenCalled();
  });

  it("puts scope and exact IDs before scoring, ordering, and limiting in both recall branches", async () => {
    const { driver, statements } = createSearchDriver();
    const embed = vi.fn(async () => [[1, 0, 0, 0]]);
    const store = new TianwangNeo4jMemoryStore({
      driver,
      embedder: { modelId: "test", dimensions: 4, embed },
      reranker: { modelId: "test", rerank: async () => [] },
    });

    await expect(store.search("memory-scope", ["allowed-1", "allowed-2"], "shared memory", 3)).resolves.toEqual([]);
    const branches = statements.filter(({ query }) => query.includes("vector.similarity.cosine") || query.includes("matchedTerms"));
    expect(branches).toHaveLength(2);
    for (const { query, parameters } of branches) {
      const scopeFilter = query.indexOf("node.collectionKey = $collectionKey");
      const idFilter = query.indexOf("node.id IN $allowedChunkIds");
      const scoring = query.indexOf("WITH node");
      const order = query.indexOf("ORDER BY");
      const limit = query.indexOf("LIMIT $limit");
      expect(scopeFilter).toBeGreaterThanOrEqual(0);
      expect(idFilter).toBeGreaterThan(scopeFilter);
      expect(scoring).toBeGreaterThan(idFilter);
      expect(order).toBeGreaterThan(scoring);
      expect(limit).toBeGreaterThan(order);
      expect(parameters).toMatchObject({ collectionKey: "memory-scope", allowedChunkIds: ["allowed-1", "allowed-2"] });
    }
    expect(embed).toHaveBeenCalledWith(["shared memory"]);
  });

  it("rejects a mismatched digest before embedding or opening a transaction", async () => {
    const { driver } = createSearchDriver();
    const embed = vi.fn(async () => [[1, 0, 0, 0]]);
    const store = new TianwangNeo4jMemoryStore({
      driver,
      embedder: { modelId: "test", dimensions: 4, embed },
      reranker: { modelId: "test", rerank: async () => [] },
    });
    const invalid = { ...projection(), digest: "0".repeat(64) };

    await expect(store.upsert(invalid)).rejects.toThrow("MEMORY_PROJECTION_DIGEST_MISMATCH");
    expect(embed).not.toHaveBeenCalled();
    expect(driver.session).not.toHaveBeenCalled();
  });
});
