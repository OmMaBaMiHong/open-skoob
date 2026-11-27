import neo4j from "neo4j-driver";
import { describe, expect, it, vi } from "vitest";
import { TianwangChunkStore } from "./neo4j-chunk-store.js";

// The chunk store value-imports TIANWANG_EMBEDDING_DIMENSIONS from
// embeddings.js, whose static @xenova/transformers import eagerly loads
// `sharp` (native binding absent under --ignore-scripts). This test drives
// neo4j only and never touches the transformers pipelines, so mock it out.
vi.mock("@xenova/transformers", () => ({
  pipeline: async () => {
    throw new Error("integration test must not load transformers pipelines");
  },
  AutoTokenizer: { from_pretrained: async () => {
    throw new Error("integration test must not load transformers pipelines");
  } },
  AutoModelForSequenceClassification: { from_pretrained: async () => {
    throw new Error("integration test must not load transformers pipelines");
  } },
}));

const uri = process.env.SKOOB_NEO4J_URI;
const RUN = uri !== undefined;

// Gated on SKOOB_NEO4J_URI (plus SKOOB_NEO4J_USER / SKOOB_NEO4J_PASSWORD /
// SKOOB_NEO4J_DATABASE). Runs against a real bolt endpoint only when the
// environment provides credentials.
//
// Dimension note: this test builds the schema with 4-dimensional vectors. A
// vector index's dimension is fixed at creation, so if the target database
// already has a `tianwang_chunk_embedding` index with different dimensions
// (e.g. the production 1024), either drop that index in the TEST database
// first (`DROP INDEX tianwang_chunk_embedding IF EXISTS`) or switch this test
// to matching-dimension vectors. Never run this against a production database.
describe.skipIf(!RUN)("TianwangChunkStore integration", () => {
  it("round-trips chunks through vector and fulltext indexes", async () => {
    const driver = neo4j.driver(uri!, neo4j.auth.basic(
      process.env.SKOOB_NEO4J_USER ?? "neo4j",
      process.env.SKOOB_NEO4J_PASSWORD ?? "",
    ));
    try {
      const store = new TianwangChunkStore({ driver, database: process.env.SKOOB_NEO4J_DATABASE });
      await store.ensureSchema(4);
      const embedding = [1, 0, 0, 0];
      await store.replaceBookChunks("it-book", "rev", [
        { id: "it-book:1:0", chapterNumber: 1, chunkIndex: 0, title: "风起云涌", text: "江湖风起云涌,侠客初入长安。", chapterSha256: "a".repeat(64), embedding },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 2_000)); // 等索引刷新
      expect(await store.vectorSearch("it-book", embedding, 5)).toHaveLength(1);
      const fulltext = await store.fulltextSearch("it-book", "侠客", 5);
      expect(fulltext.map((chunk) => chunk.id)).toContain("it-book:1:0");
      await store.deleteBook("it-book");
    } finally {
      await driver.close();
    }
  }, 60_000);
});
