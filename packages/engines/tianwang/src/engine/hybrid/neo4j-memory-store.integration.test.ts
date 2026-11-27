import { randomUUID } from "node:crypto";
import neo4j, { type Driver } from "neo4j-driver";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TianwangMemoryProjection } from "../../retrieval.js";
import { memoryProjectionDigest, TianwangNeo4jMemoryStore } from "./neo4j-memory-store.js";

// Only the dedicated local M3.2 test container may enable this suite.
const uri = process.env.SKOOB_MEMORY_NEO4J_TEST_URI;
const RUN = uri !== undefined;
const scopes = new Set<string>();
let driver: Driver | undefined;
let store: TianwangNeo4jMemoryStore | undefined;

describe.skipIf(!RUN)("TianwangNeo4jMemoryStore integration", () => {
  beforeAll(() => {
    driver = neo4j.driver(uri!, neo4j.auth.basic(
      process.env.SKOOB_MEMORY_NEO4J_TEST_USER ?? "neo4j",
      process.env.SKOOB_MEMORY_NEO4J_TEST_PASSWORD ?? "",
    ));
    store = new TianwangNeo4jMemoryStore({
      driver,
      embedder: {
        modelId: "memory-test-embedder",
        dimensions: 4,
        async embed(texts) {
          return texts.map((text) => text.toLowerCase().includes("needle") ? [1, 0, 0, 0] : [0, 1, 0, 0]);
        },
      },
      reranker: {
        modelId: "memory-test-reranker",
        async rerank(_query, texts) { return texts.map((_text, index) => texts.length - index); },
      },
    });
  });

  afterAll(async () => {
    if (store) {
      for (const scope of scopes) await store.purge(scope).catch(() => undefined);
    }
    await driver?.close();
  });

  it("prefilters the exact authorized IDs before vector or lexical topK and isolates TianwangMemoryChunk", async () => {
    const scope = newScope("prefilter");
    const allowed = projection(scope, "allowed-revision", [
      { title: "Allowed", text: "ordinary authorized memory" },
    ]);
    const excluded = projection(scope, "excluded-revision", Array.from({ length: 20 }, (_unused, index) => ({
      title: `Excluded ${index}`,
      text: `needle secret phrase ${index}`,
    })));
    const allowedChunkId = allowed.chunks[0]!.id;
    const genericId = `generic:${scope}`;
    try {
      await driver!.executeQuery(
        "CREATE (:TianwangChunk {bookId: $scope, id: $id, text: $text})",
        { scope, id: allowedChunkId, text: "generic row must stay unchanged" },
      );
      await store!.upsert(allowed);
      await store!.upsert(excluded);

      await expect(store!.search(scope, [allowedChunkId], "needle secret phrase", 1)).resolves.toEqual([allowedChunkId]);
      await expect(store!.search(scope, ["missing-id"], "needle secret phrase", 1)).rejects.toThrow("MEMORY_INDEX_INCOMPLETE");

      const generic = await driver!.executeQuery(
        "MATCH (chunk:TianwangChunk {bookId: $scope, id: $id}) RETURN chunk.text AS text",
        { scope, id: allowedChunkId },
      );
      expect(generic.records[0]?.get("text")).toBe("generic row must stay unchanged");
      const privateCount = await driver!.executeQuery(
        "MATCH (chunk:TianwangMemoryChunk {collectionKey: $scope}) RETURN count(chunk) AS count",
        { scope },
      );
      expect(Number(privateCount.records[0]?.get("count"))).toBe(21);
    } finally {
      await driver!.executeQuery("MATCH (chunk:TianwangChunk {bookId: $scope}) DETACH DELETE chunk", { scope });
      await store!.purge(scope);
      scopes.delete(scope);
    }
  });

  it("fences revision invalidation and same-scope concurrent upsert/purge", async () => {
    const scope = newScope("fence");
    const revision = projection(scope, "revision-doomed", [{ title: "Fenced", text: "needle before invalidation" }]);
    const concurrent = projection(scope, "revision-race", [{ title: "Race", text: "needle racing purge" }]);
    try {
      const outcomes = await Promise.allSettled([
        store!.upsert(revision),
        store!.invalidate(scope, [revision.revisionId]),
      ]);
      expect(outcomes).toHaveLength(2);
      await expect(store!.upsert(revision)).rejects.toThrow("MEMORY_REVISION_TOMBSTONED");
      await expect(store!.search(scope, revision.chunks.map((chunk) => chunk.id), "needle", 3)).rejects.toThrow("MEMORY_INDEX_INCOMPLETE");

      await Promise.allSettled([
        store!.upsert(concurrent),
        store!.purge(scope),
      ]);
      await expect(store!.upsert(concurrent)).rejects.toThrow("MEMORY_SCOPE_PURGED");
      await expect(store!.search(scope, concurrent.chunks.map((chunk) => chunk.id), "needle", 3)).rejects.toThrow("MEMORY_INDEX_INCOMPLETE");

      const scopeState = await driver!.executeQuery(
        "MATCH (scope:TianwangMemoryScope {collectionKey: $scope}) RETURN scope.purged AS purged",
        { scope },
      );
      expect(scopeState.records[0]?.get("purged")).toBe(true);
      const revisionState = await driver!.executeQuery(
        "MATCH (revision:TianwangMemoryRevision {collectionKey: $scope, revisionId: $revisionId}) RETURN revision.tombstoned AS tombstoned",
        { scope, revisionId: revision.revisionId },
      );
      expect(revisionState.records[0]?.get("tombstoned")).toBe(true);
    } finally {
      await store!.purge(scope);
      scopes.delete(scope);
    }
  });

  it("serializes concurrent revisions in one collection and verifies receipts from persisted rows", async () => {
    const scope = newScope("serial");
    const projections = Array.from({ length: 8 }, (_unused, index) => projection(scope, `revision-${index}`, [
      { title: `Title ${index}`, text: `memory content ${index}` },
    ]));
    try {
      const receipts = await Promise.all(projections.map((item) => store!.upsert(item)));
      expect(receipts.map((receipt) => receipt.digest)).toEqual(projections.map((item) => item.digest));
      expect(receipts.map((receipt) => receipt.chunkIds)).toEqual(projections.map((item) => item.chunks.map((chunk) => chunk.id)));
      const chunks = await driver!.executeQuery(
        "MATCH (chunk:TianwangMemoryChunk {collectionKey: $scope}) RETURN count(chunk) AS count",
        { scope },
      );
      expect(Number(chunks.records[0]?.get("count"))).toBe(8);
    } finally {
      await store!.purge(scope);
      scopes.delete(scope);
    }
  });
});

function newScope(label: string): string {
  const scope = `m32-test-${label}-${randomUUID()}`;
  scopes.add(scope);
  return scope;
}

function projection(
  collectionKey: string,
  revisionId: string,
  chunks: ReadonlyArray<{ readonly title: string; readonly text: string }>,
): TianwangMemoryProjection {
  const body = {
    collectionKey,
    revisionId,
    contentHash: "c".repeat(64),
    compilerVersion: "test-compiler-v1",
    chunks: chunks.map((chunk, chunkIndex) => ({
      ...chunk,
      chunkIndex,
      id: `${collectionKey}:${revisionId}:test-compiler-v1:${chunkIndex}`,
    })),
  };
  return { ...body, digest: memoryProjectionDigest(body) };
}
