import neo4j, { type Driver } from "neo4j-driver";
import { describe, expect, it, vi } from "vitest";
import { TianwangChunkStore, TIANWANG_CHUNK_FULLTEXT_INDEX, TIANWANG_CHUNK_VECTOR_INDEX } from "./neo4j-chunk-store.js";

// neo4j-chunk-store.ts value-imports TIANWANG_EMBEDDING_DIMENSIONS from
// embeddings.js, which statically imports @xenova/transformers. The real module
// eagerly loads `sharp`, whose native binding is absent under --ignore-scripts,
// so it is mocked out here; these tests never call the transformers pipelines.
vi.mock("@xenova/transformers", () => ({
  pipeline: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  },
  AutoTokenizer: { from_pretrained: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  } },
  AutoModelForSequenceClassification: { from_pretrained: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  } },
}));

interface RecordedQuery { readonly cypher: string; readonly params: unknown }

function fakeDriver(run: (query: RecordedQuery) => unknown): { driver: Driver; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = [];
  const driver = {
    executeQuery: async (cypher: string, params?: unknown) => {
      queries.push({ cypher, params });
      return run({ cypher, params });
    },
  } as unknown as Driver;
  return { driver, queries };
}

describe("TianwangChunkStore", () => {
  it.each([512, neo4j.int(512)])("keeps an index whose dimension already matches (%s)", async dimensions => {
    const { driver, queries } = fakeDriver(({ cypher }) => ({ records: cypher.startsWith("SHOW VECTOR INDEXES") ? [{ get: () => ({ indexConfig: { "vector.dimensions": dimensions } }) }] : [] }));
    await new TianwangChunkStore({ driver }).ensureSchema(512);
    expect(queries.some(query => query.cypher.startsWith("DROP INDEX"))).toBe(false);
  });

  it.each([1024, neo4j.int(1024)])("recreates an index only when its dimension differs (%s)", async dimensions => {
    const { driver, queries } = fakeDriver(({ cypher }) => ({ records: cypher.startsWith("SHOW VECTOR INDEXES") ? [{ get: () => ({ indexConfig: { "vector.dimensions": dimensions } }) }] : [] }));
    await new TianwangChunkStore({ driver }).ensureSchema(512);
    expect(queries.some(query => query.cypher.startsWith(`DROP INDEX ${TIANWANG_CHUNK_VECTOR_INDEX}`))).toBe(true);
  });

  it("normalizes new portrait metadata and searches legacy aliases without rebuilding vectors", async () => {
    const { driver, queries } = fakeDriver(() => ({ records: [] }));
    const store = new TianwangChunkStore({ driver });
    await store.replaceBookChunks("collection:agent-portraits", undefined, [{
      id: "portrait-1", chapterNumber: 0, chunkIndex: 0, title: "港口", text: "原档案",
      chapterSha256: "sha", embedding: [0.1], entityKind: "Location", agentType: "Location",
    }]);
    expect(queries.at(-1)?.params).toMatchObject({ chunks: [{ id: "portrait-1", text: "原档案", embedding: [0.1], entityKind: "location", agentType: "background" }] });
    await store.vectorSearch("collection:agent-portraits", [0.1], 5, { entityKind: "Location", agentType: "background" });
    await store.fulltextSearch("collection:agent-portraits", "港口", 5, { entityKind: "location", agentType: "background" });
    for (const query of queries.slice(-2)) {
      expect(query.cypher).toContain("MATCH (node:TianwangChunk {bookId: $bookId})");
      expect(query.cypher).toContain("toLower(node.entityKind) IN $entityKindAliases");
      expect(query.params).toMatchObject({ entityKind: "location", entityKindAliases: ["location", "地点", "地图"], agentTypeAliases: ["location", "地点", "地图"] });
    }
    await store.fulltextSearch("collection:agent-portraits", "港口", 5, { entityKind: "location", agentType: "protagonist" });
    expect(queries.at(-1)?.params).toMatchObject({ agentTypeAliases: [] });
    await store.fulltextSearch("collection:agent-portraits", "梦境", 5, { entityKind: "梦境载体", agentType: "一次性配角" });
    expect(queries.at(-1)?.params).toMatchObject({ entityKind: "梦境载体", entityKindAliases: [], agentTypeAliases: [] });
  });
  it("replaces chapter rows inside one managed transaction and closes it on write failure", async () => {
    const run = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("transaction rolled back"));
    const executeWrite = vi.fn(async (work: (tx: { run: typeof run }) => Promise<void>) => work({ run }));
    const close = vi.fn(async () => undefined);
    const session = vi.fn(() => ({ executeWrite, close }));
    const store = new TianwangChunkStore({ driver: { session } as unknown as Driver });
    await expect(store.replaceChapterChunks("b", 3, [{ id: "b:3:0", chapterNumber: 3, chunkIndex: 0, title: "new", text: "body", chapterSha256: "sha", embedding: [1] }])).rejects.toThrow("transaction rolled back");
    expect(executeWrite).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![0]).toContain("coalesce(c.kind,'chapter')='chapter'");
    expect(run.mock.calls[1]![0]).toContain("UNWIND $chunks");
    expect(close).toHaveBeenCalledOnce();
  });
  it("repairs title and graph ownership from saved or legacy entity evidence without touching vectors", async () => {
    const { driver, queries } = fakeDriver(() => ({ records: [] }));
    await new TianwangChunkStore({ driver }).repairChapterChunks("book", 2, "renamed", "new-graph");
    expect(queries).toHaveLength(1);
    const query = queries[0]!;
    expect(query.params).toMatchObject({ bookId: "book", title: "renamed", graphId: "new-graph" });
    expect(query.cypher).toContain("coalesce(c.kind, 'chapter') = 'chapter'");
    expect(query.cypher).toContain("SET c.title = $title");
    expect(query.cypher).toContain("c.graphEntityNames IS NULL THEN legacyEntities");
    expect(query.cypher).toContain("FOREACH (link IN links | DELETE link)");
    expect(query.cypher).toContain("MERGE (chapter:Chapter {graph_id: $graphId");
    expect(query.cypher).toContain("MERGE (e:Entity {graph_id: $graphId");
    expect(query.cypher).not.toContain("embedding");
    expect(query.cypher).not.toContain("DELETE c");
  });
  it("ensures constraint, vector index and cjk fulltext index", async () => {
    // ensureSchema now probes SHOW VECTOR INDEXES (reads .records[0]) before
    // (re)creating the vector index, so the fake must return a records array.
    const { driver, queries } = fakeDriver(() => ({ records: [] }));
    const store = new TianwangChunkStore({ driver });
    await store.ensureSchema();
    const cyphers = queries.map((query) => query.cypher).join("\n");
    expect(cyphers).toContain("CREATE CONSTRAINT tianwang_chunk_id IF NOT EXISTS");
    expect(cyphers).toContain(`CREATE VECTOR INDEX ${TIANWANG_CHUNK_VECTOR_INDEX} IF NOT EXISTS`);
    expect(cyphers).toContain("vector.dimensions");
    expect(cyphers).toContain(`CREATE FULLTEXT INDEX ${TIANWANG_CHUNK_FULLTEXT_INDEX} IF NOT EXISTS`);
    expect(cyphers).toContain("cjk");
  });

  it("replaces a book's chunks transactionally", async () => {
    const { driver, queries } = fakeDriver(() => ({}));
    const store = new TianwangChunkStore({ driver });
    await store.replaceBookChunks("book-1", "rev-1", [{
      id: "book-1:1:0", chapterNumber: 1, chunkIndex: 0, title: "一", text: "正文", chapterSha256: "a".repeat(64), embedding: [0.1, 0.2],
    }]);
    const cyphers = queries.map((query) => query.cypher).join("\n");
    // DETACH 必需：chunk 被图谱回链，重建索引时裸 DELETE 会抛 still has relationships。
    expect(cyphers).toContain("MATCH (c:TianwangChunk {bookId: $bookId}) DETACH DELETE c");
    expect(cyphers).toContain("UNWIND $chunks AS chunk");
    expect(queries.at(-1)?.params).toMatchObject({ bookId: "book-1" });
  });

  it("starts both scoped retrieval paths with bookId and uses global indexes only for unscoped searches", async () => {
    // Mirrors the real driver shape: record.get("node") is a Node with
    // .properties, record.get("score") is a number.
    const properties = { id: "book-1:1:0", chapterNumber: 1, chunkIndex: 0, title: "一", text: "正文", chapterSha256: "a".repeat(64) };
    const { driver, queries } = fakeDriver(() => ({
      records: [{ get: (key: string) => (key === "node" ? { properties } : 0.9) }],
    }));
    const store = new TianwangChunkStore({ driver });
    const vectorHits = await store.vectorSearch("book-1", [0.1], 5);
    expect(vectorHits).toHaveLength(1);
    expect(vectorHits[0]).toMatchObject({ id: "book-1:1:0", chapterNumber: 1, score: 0.9 });
    await store.fulltextSearch("book-1", "风云，变幻 风云", 5);
    await store.vectorSearch("", [0.1], 5);
    await store.fulltextSearch("", "风云 变幻", 5);
    const [vectorQuery, fulltextQuery, globalVectorQuery, globalFulltextQuery] = queries;
    // 限定了书：只在这本书的块里算相似度，不是全库近邻再过滤（那样常常过滤成空）。
    expect(vectorQuery!.cypher).toContain("MATCH (node:TianwangChunk {bookId: $bookId})");
    expect(vectorQuery!.cypher).toContain("vector.similarity.cosine");
    expect(vectorQuery!.cypher).not.toContain("db.index.vector.queryNodes");
    expect(vectorQuery!.params).toMatchObject({ bookId: "book-1" });
    // 全库检索才走向量索引。
    expect(globalVectorQuery!.cypher).toContain("db.index.vector.queryNodes");
    expect(fulltextQuery!.cypher).toContain("MATCH (node:TianwangChunk {bookId: $bookId})");
    expect(fulltextQuery!.cypher).toContain("USING INDEX node:TianwangChunk(bookId)");
    expect(fulltextQuery!.cypher).not.toContain("db.index.fulltext.queryNodes");
    expect(fulltextQuery!.params).toMatchObject({ bookId: "book-1", terms: ["风云", "变幻"] });
    expect(globalFulltextQuery!.cypher).toContain("db.index.fulltext.queryNodes");
    expect(globalFulltextQuery!.params).toMatchObject({ query: "风云 OR 变幻" });
  });

  it("linkChunkGraph builds Chapter/Entity BELONGS_TO edges and getChunkGraphNode reads them back", async () => {
    const { driver, queries } = fakeDriver((query) => {
      if (query.cypher.includes("RETURN labels(n)")) {
        return {
          records: [
            { get: (key: string) => (key === "labels" ? ["Entity"] : { properties: { name: "林七", type: "人物", persona: "主角" } }) },
            { get: (key: string) => (key === "labels" ? ["Chapter"] : { properties: { title: "第一章" } }) },
          ],
        };
      }
      return { records: [] };
    });
    const store = new TianwangChunkStore({ driver });
    // graphId 显式传入(不再假设 bookId == graphId)。
    const entityEdgeCount = await store.linkChunkGraph("graph-1", {
      chapterLinks: [{ chunkId: "book-1:1:0", chapterNumber: 1 }],
      entityLinks: [
        { chunkId: "book-1:1:0", entityName: "林七", entityType: "人类" },
        { chunkId: "", entityName: "空块" },
        { chunkId: "book-1:1:1", entityName: "  " },
      ],
    });
    const cyphers = queries.map((query) => query.cypher).join("\n");
    expect(cyphers).toContain("MERGE (chapter:Chapter {graph_id: $graphId, number: link.chapterNumber})");
    expect(cyphers).toContain("MERGE (c)-[:BELONGS_TO]->(chapter)");
    expect(cyphers).toContain("MERGE (e:Entity {graph_id: $graphId, name: link.entityName})");
    expect(cyphers).toContain("MERGE (c)-[:BELONGS_TO]->(e)");
    // 空 chunkId / 空实体名被过滤,entity 边只建 1 条。
    expect(entityEdgeCount).toBe(1);
    const node = await store.getChunkGraphNode("book-1:1:0");
    expect(node?.entity?.name).toBe("林七");
    expect(node?.chapter?.title).toBe("第一章");
  });
});

it("only completes the current content revision and does not reuse fallback hash vectors as semantic vectors", async () => {
  const { driver, queries } = fakeDriver(() => ({ records: [] }));
  await new TianwangChunkStore({ driver }).completeCollectionEmbeddings("source", [{ id: "saved", chapterNumber: 1, chunkIndex: 0, chapterSha256: "sha", title: "title", text: "text", embedding: [1, 0], embeddingFingerprint: "current-content" }], false);
  expect(queries[0]?.cypher).toContain("WHERE c.embeddingFingerprint = chunk.embeddingFingerprint");
  expect(queries[0]?.cypher).toContain("CASE WHEN $reusable THEN c.embeddingFingerprint ELSE null END");
  expect(queries[0]?.params).toMatchObject({ reusable: false, chunks: [{ id: "saved", embeddingFingerprint: "current-content", embedding: [1,0] }] });
});
