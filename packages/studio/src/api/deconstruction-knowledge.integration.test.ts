import { randomUUID } from "node:crypto";
import neo4j from "neo4j-driver";
import { describe, expect, it } from "vitest";
import { knowledgeRows, withWritingKnowledge } from "./deconstruction-knowledge.js";
import { createAnalysisCheckpointStore } from "./deconstruction-analysis-store.js";
import { readAssetPage } from "./deconstruction-view.js";

describe.runIf(process.env.RUN_NEO4J_TESTS === "1")("writing knowledge in Neo4j", () => {
  it("reuses definitions, isolates books and revisions, and atomically commits assets and observations", async () => {
    const driver = neo4j.driver(process.env.SKOOB_NEO4J_URI!, neo4j.auth.basic(
      process.env.SKOOB_NEO4J_USER ?? "neo4j", process.env.SKOOB_NEO4J_PASSWORD!));
    const prefix = `test-writing-knowledge-${randomUUID()}`;
    const books = [`${prefix}-a`, `${prefix}-b`];
    const query = async (cypher: string, params: Record<string, unknown> = {}) => {
      const session = driver.session();
      try { return (await session.run(cypher, params)).records.map(row => row.toObject()); }
      finally { await session.close(); }
    };
    const graph = { executeRead: query as any, executeWrite: query as any };
    const original = { dimension: "hook", label: `${prefix}-设定钩子`, slot: "opening-hook", chapter: 1, evidence: "本书设定",
      displayLabels: [{ dimension: "hook", code: `${prefix}-hook`, zh: `${prefix}-设定钩子`, en: "A newly discovered hook" }] };
    const cypher = withWritingKnowledge("MERGE (g:Graph {graph_id:$graphId}) SET g.genre = $genre");
    const params = (graphId: string, sourceRevision: string) => ({ graphId, sourceRevision, genre: "新类型",
      knowledgeRows: knowledgeRows(graphId, sourceRevision, [{ ...original, evidence: `${graphId} 的具体写法` }]) });
    try {
      await query("CREATE CONSTRAINT skoob_writing_concept_id IF NOT EXISTS FOR (c:WritingConcept) REQUIRE c.id IS UNIQUE");
      await query("CREATE CONSTRAINT skoob_writing_observation_id IF NOT EXISTS FOR (o:WritingObservation) REQUIRE o.id IS UNIQUE");
      await Promise.all(books.map(book => query(cypher, params(book, "r1"))));
      const checkpoints = createAnalysisCheckpointStore(graph, books[0]!, "r1");
      const completeResponse = { relationships: Array.from({ length: 25 }, (_, i) => ({ from: `人物${i}`, to: "故乡", type: "共同记忆" })), text: "完整资料".repeat(500) };
      await checkpoints.write("relations-1", completeResponse);
      expect(await createAnalysisCheckpointStore(graph, books[0]!, "r1").read("relations-1")).toEqual(completeResponse);
      expect(await createAnalysisCheckpointStore(graph, books[1]!, "r1").read("relations-1")).toBeUndefined();
      await query(cypher, params(books[0]!, "r1"));
      const definitions = await query("MATCH (c:WritingConcept {label:$label}) RETURN count(c) AS n", { label: original.label });
      expect(definitions[0]!.n.toNumber()).toBe(1);
      for (const book of books) {
        const page = await readAssetPage(graph, book, "writing-knowledge");
        expect(page.total).toBe(1);
        expect(page.items[0]!.summary).toBe(`${book} 的具体写法`);
        expect(page.items[0]!.displayName).toEqual({ zh: original.label, en: "A newly discovered hook" });
        expect(page.items[0]!.labelCode).toBe(`${prefix}-hook`);
      }
      const stored = await query("MATCH (o:WritingObservation {graph_id:$graphId}) RETURN o.label_code AS code, o.label_zh AS zh, o.label_en AS en", { graphId: books[0] });
      expect(stored[0]).toEqual({ code: `${prefix}-hook`, zh: original.label, en: "A newly discovered hook" });
      const withoutTranslation = params(books[0]!, "r1");
      withoutTranslation.knowledgeRows[0]!.labelZh = null;
      withoutTranslation.knowledgeRows[0]!.labelEn = null;
      withoutTranslation.knowledgeRows[0]!.labelCode = null;
      await query(cypher, withoutTranslation);
      expect((await readAssetPage(graph, books[0]!, "writing-knowledge")).items[0]!.displayName?.en).toBe("A newly discovered hook");
      const bad = params(books[0]!, "bad-revision");
      await expect(query(cypher, { ...bad, genre: "不应落库", knowledgeRows: [{ ...bad.knowledgeRows[0], evidence: { invalid: true } }] })).rejects.toThrow();
      const bookRow = await query("MATCH (g:Graph {graph_id:$graphId}) RETURN g.genre AS genre", { graphId: books[0] });
      expect(bookRow[0]!.genre).toBe("新类型");
      await query(cypher, params(books[0]!, "r2"));
      expect((await readAssetPage(graph, books[0]!, "writing-knowledge")).total).toBe(1);
      const saved = await query("MATCH (o:WritingObservation {graph_id:$graphId}) RETURN count(o) AS n", { graphId: books[0] });
      expect(saved[0]!.n.toNumber()).toBe(2); // 旧版仍在，当前查询只用新版本。
    } finally {
      await query("MATCH (n) WHERE n.graph_id IN $books DETACH DELETE n", { books });
      await query("MATCH (n:WritingConcept {label:$label}) DETACH DELETE n", { label: original.label });
      await driver.close();
    }
  }, 30_000);
});
