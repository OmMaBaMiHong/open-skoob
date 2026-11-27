/**
 * 一次性补全脚本:《无限恐怖》历史拆解数据补入知识图谱(测试数据)。
 *
 * 背景:当年拆书因 bug 只入了 RAG chunk(6143 个,含向量),书的知识图缺失
 * (无 Graph 根、无实体、无块→实体边;拆书设定 53 条已在图谱)。
 * 本脚本补全:
 * 1. Graph 根节点 + Book 根 + 既有 306 个 Chapter 挂到书图(HAS_CHAPTER);
 * 2. 按章抽样跑 addText(LLM NER)——实体 MERGE + HAS_ENTITY + 类型归属;
 * 3. 章内 chunk 与实体按名字共现补「块→实体」BELONGS_TO 边(无 LLM 成本)。
 *
 * 用法:cd packages/studio && node_modules/.bin/tsx scripts/ingest-wuxian-graph.ts [startChapter] [endChapter]
 * 默认 1..100(主要角色前 100 章基本出场);幂等(MERGE),可分批重跑扩大范围。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import neo4j from "neo4j-driver";
import { createTianyanEngine } from "@skoob/tianyan";
import { createStudioLlmGateway } from "../src/api/studio-llm-gateway.js";

const GRAPH_ID = "wuxian-kongbu";
const BOOK_TITLE = "无限恐怖";
const startChapter = Math.max(1, Number(process.argv[2] ?? 1) || 1);
const endChapter = Math.max(startChapter, Number(process.argv[3] ?? 100) || 100);

interface ProjectConfigShape {
  readonly llm?: Record<string, unknown>;
  readonly neo4j?: { uri?: string; user?: string; password?: string };
}

async function main(): Promise<void> {
  const projectRoot = join(import.meta.dirname, "..", "..", "..");
  const cfg = JSON.parse(await readFile(join(projectRoot, "skoob.json"), "utf-8")) as ProjectConfigShape;
  const neo4jUri = (process.env.SKOOB_NEO4J_URI ?? cfg.neo4j?.uri ?? "bolt://127.0.0.1:7687")
    .replace(/^bolt:\/\/localhost(?=:|\/|$)/, "bolt://127.0.0.1");
  const neo4jUser = process.env.SKOOB_NEO4J_USER ?? cfg.neo4j?.user ?? "neo4j";
  const neo4jPassword = process.env.SKOOB_NEO4J_PASSWORD ?? cfg.neo4j?.password ?? "";

  const engine = createTianyanEngine({
    llm: await createStudioLlmGateway({ projectRoot, config: cfg.llm ?? {} }),
    neo4j: { uri: neo4jUri, user: neo4jUser, password: neo4jPassword },
  });
  const driver = neo4j.driver(neo4jUri, neo4j.auth.basic(neo4jUser, neo4jPassword));
  const run = async <T>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> =>
    (await driver.executeQuery(cypher, params)).records.map((record) => record.toObject() as T);

  // 1) 书图根 + Book 根 + 章挂书。
  await engine.graphBuilder.createGraph(BOOK_TITLE, { graphId: GRAPH_ID, bookId: GRAPH_ID }).catch(async () => {
    // 已存在时 createGraph 会因重复 CREATE 失败——MERGE 兜底。
    await run(`MERGE (g:Graph {id: $id}) ON CREATE SET g.name = $name, g.title = $name`, { id: GRAPH_ID, name: BOOK_TITLE });
  });
  await engine.graphBuilder.createRootNode(GRAPH_ID, { name: BOOK_TITLE, attributes: { genre: "无限流", note: "历史拆解补入(测试数据)" } }).catch(() => undefined);
  const attached = await run<{ c: { toNumber(): number } }>(
    `MATCH (ch:Chapter {graph_id: $id}), (g:Graph {id: $id})
     WHERE NOT (g)-[:HAS_CHAPTER]->(ch)
     MERGE (g)-[:HAS_CHAPTER]->(ch) RETURN count(ch) AS c`, { id: GRAPH_ID },
  );
  console.log(`[1/3] graph root ready, chapters attached: ${attached[0]?.c?.toNumber?.() ?? 0}`);

  // 2) 按章 addText(LLM NER)。
  const chapters = await run<{ number: number; title: string | null; text: string }>(
    `MATCH (c:TianwangChunk {bookId: $id})
     WITH c, toInteger(split(c.id, ':')[1]) AS num
     WHERE num >= $start AND num <= $end
     WITH num, c ORDER BY c.chunkIndex
     WITH num, collect(c.text) AS parts, head(collect(c.title)) AS title
     RETURN num AS number, title, reduce(acc = '', p IN parts | acc + p) AS text
     ORDER BY num`, { id: GRAPH_ID, start: startChapter, end: endChapter },
  );
  console.log(`[2/3] chapters to ingest: ${chapters.length} (${startChapter}..${endChapter})`);
  for (const chapter of chapters) {
    if (!chapter.text.trim()) continue;
    try {
      await engine.graphBuilder.addText(GRAPH_ID, chapter.text);
      // 3) 章内 chunk ↔ 实体共现补边(便宜,无 LLM)。
      await run(
        `MATCH (c:TianwangChunk {bookId: $id}) WHERE toInteger(split(c.id, ':')[1]) = $num
         MATCH (e:Entity {graph_id: $id})
         WHERE size(e.name) >= 2 AND c.text CONTAINS e.name
         MERGE (c)-[:BELONGS_TO]->(e)`,
        { id: GRAPH_ID, num: chapter.number },
      );
      const entityCount = await run<{ c: { toNumber(): number } }>(
        `MATCH (e:Entity {graph_id: $id}) RETURN count(e) AS c`, { id: GRAPH_ID },
      );
      console.log(`  ch${chapter.number} done · entities total: ${entityCount[0]?.c?.toNumber?.() ?? 0}`);
    } catch (error) {
      console.warn(`  ch${chapter.number} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const summary = await run<{ e: { toNumber(): number }; ch: { toNumber(): number }; edges: { toNumber(): number } }>(
    `MATCH (g:Graph {id: $id})
     OPTIONAL MATCH (g)-[:HAS_ENTITY]->(e:Entity)
     WITH g, count(e) AS e
     OPTIONAL MATCH (g)-[:HAS_CHAPTER]->(ch:Chapter)
     WITH g, e, count(ch) AS ch
     MATCH (:TianwangChunk {bookId: $id})-[:BELONGS_TO]->(:Entity)
     RETURN e, ch, count(*) AS edges`, { id: GRAPH_ID },
  );
  console.log(`[3/3] done · entities: ${summary[0]?.e?.toNumber?.() ?? 0}, chapters: ${summary[0]?.ch?.toNumber?.() ?? 0}, chunk→entity edges: ${summary[0]?.edges?.toNumber?.() ?? 0}`);
  await driver.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
