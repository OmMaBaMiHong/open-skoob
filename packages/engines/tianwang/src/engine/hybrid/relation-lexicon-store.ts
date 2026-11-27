import type { Driver } from "neo4j-driver";
import neo4j from "neo4j-driver";
import type { TianwangEmbedder } from "./embeddings.js";

/**
 * 关系词库的向量索引 —— 独立的节点标签与向量索引。
 *
 * 不复用正文块那个索引：那边是「全库 Top-K 之后再按集合过滤」，书越多，
 * 几千个词条越容易被几十万正文块挤出候选，查不到就是查不到。词库自己一个索引，
 * 近邻只在词条之间比。
 *
 * 词条来自 core 的 relation-lexicon.json（融合词林/知网/亲属称谓/网文词表生成），
 * 版本号变了才重灌；灌库是幂等的，旧版本的词条会被清掉。
 */
export const RELATION_LEXICON_VECTOR_INDEX = "relation_lexicon_vector";

export interface RelationLexiconTermInput {
  readonly word: string;
  readonly category: string;
  readonly source: string;
}

export interface RelationLexiconHit {
  readonly word: string;
  readonly category: string;
  /** 余弦相似度（-1..1），已从 Neo4j 的 (1+cos)/2 换算回来。 */
  readonly score: number;
}

export class RelationLexiconStore {
  constructor(private readonly deps: { driver: Driver; database?: string; embedder: TianwangEmbedder }) {}

  private cfg() {
    return this.deps.database ? { database: this.deps.database } : {};
  }

  private async ensureSchema(dimensions: number): Promise<void> {
    const { driver } = this.deps;
    await driver.executeQuery(
      "CREATE CONSTRAINT relation_lexicon_term_id IF NOT EXISTS FOR (t:RelationLexiconTerm) REQUIRE t.id IS UNIQUE", {}, this.cfg());
    const existing = await driver.executeQuery(
      "SHOW VECTOR INDEXES YIELD name, options WHERE name = $name RETURN options", { name: RELATION_LEXICON_VECTOR_INDEX }, this.cfg());
    const options = existing.records[0]?.get("options") as { indexConfig?: Record<string, unknown> } | undefined;
    const current = options?.indexConfig?.["vector.dimensions"];
    if (current !== undefined && Number(current) !== dimensions) {
      await driver.executeQuery(`DROP INDEX ${RELATION_LEXICON_VECTOR_INDEX}`, {}, this.cfg());
    }
    await driver.executeQuery(
      `CREATE VECTOR INDEX ${RELATION_LEXICON_VECTOR_INDEX} IF NOT EXISTS
       FOR (t:RelationLexiconTerm) ON (t.embedding)
       OPTIONS {indexConfig: {\`vector.dimensions\`: ${dimensions}, \`vector.similarity_function\`: 'cosine'}}`, {}, this.cfg());
  }

  /** 当前索引里的词库版本与向量模型；和传入的一致就不用重灌。 */
  private async currentStamp(): Promise<string | null> {
    const result = await this.deps.driver.executeQuery(
      "MATCH (m:RelationLexiconMeta {id:'meta'}) RETURN m.stamp AS stamp", {}, this.cfg());
    return (result.records[0]?.get("stamp") as string | undefined) ?? null;
  }

  /**
   * 灌词库。返回写入的词条数（版本未变返回 0）。
   * 向量模型不是语义模式（哈希兜底）时不灌：哈希向量的「近邻」没有语义，灌进去只会误导。
   */
  async sync(terms: readonly RelationLexiconTermInput[], version: string, onProgress?: (done: number, total: number) => void): Promise<number> {
    // 先真调一次：远端向量服务在第一次调用前报 unloaded，按它判断会永远不灌。
    const [probe] = await this.deps.embedder.embed(["关系"]);
    const runtime = this.deps.embedder.runtime;
    if (runtime?.mode === "hash") return 0;
    const dimensions = probe?.length ?? 0;
    if (!dimensions) throw new Error("关系词库：向量模型没有返回向量");
    const stamp = JSON.stringify([version, runtime?.modelId ?? "unknown", dimensions]);
    if (await this.currentStamp() === stamp) return 0;
    await this.ensureSchema(dimensions);
    const BATCH = 64;
    for (let offset = 0; offset < terms.length; offset += BATCH) {
      const batch = terms.slice(offset, offset + BATCH);
      const vectors = await this.deps.embedder.embed(batch.map((t) => t.word));
      if (vectors.length !== batch.length) throw new Error("关系词库：向量条数与词条数不一致");
      await this.deps.driver.executeQuery(
        `UNWIND $rows AS row
         MERGE (t:RelationLexiconTerm {id: row.word})
         SET t.word = row.word, t.category = row.category, t.source = row.source, t.stamp = $stamp,
             t.embedding = row.embedding`,
        { stamp, rows: batch.map((t, i) => ({ ...t, embedding: vectors[i] })) }, this.cfg());
      onProgress?.(Math.min(offset + BATCH, terms.length), terms.length);
    }
    await this.deps.driver.executeQuery(
      `MATCH (t:RelationLexiconTerm) WHERE t.stamp <> $stamp
       CALL { WITH t DETACH DELETE t } IN TRANSACTIONS OF 1000 ROWS`, { stamp }, this.cfg())
      .catch(async () => {
        // 老版本 Neo4j 不支持在 executeQuery 里跑 IN TRANSACTIONS：词条量小，直接删。
        await this.deps.driver.executeQuery("MATCH (t:RelationLexiconTerm) WHERE t.stamp <> $stamp DETACH DELETE t", { stamp }, this.cfg());
      });
    await this.deps.driver.executeQuery(
      "MERGE (m:RelationLexiconMeta {id:'meta'}) SET m.stamp = $stamp, m.terms = $count, m.updated_at = datetime()",
      { stamp, count: terms.length }, this.cfg());
    return terms.length;
  }

  async search(query: string, limit = 5): Promise<RelationLexiconHit[]> {
    const text = query.trim();
    if (!text) return [];
    const [embedding] = await this.deps.embedder.embed([text]);
    if (this.deps.embedder.runtime?.mode === "hash") return [];
    if (!embedding?.length) return [];
    const result = await this.deps.driver.executeQuery(
      `CALL db.index.vector.queryNodes('${RELATION_LEXICON_VECTOR_INDEX}', $limit, $embedding)
       YIELD node, score RETURN node.word AS word, node.category AS category, score`,
      { limit: neo4j.int(limit), embedding: [...embedding] }, this.cfg());
    return result.records.map((r) => ({
      word: String(r.get("word")),
      category: String(r.get("category")),
      score: 2 * Number(r.get("score")) - 1,
    }));
  }
}
