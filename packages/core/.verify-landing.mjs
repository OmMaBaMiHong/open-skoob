/** 拆完之后逐项核对：第一、二批该落地的东西到底落了没有。 */
import { Pool } from "pg";
import neo4j from "neo4j-driver";

const SLUG = process.argv[2] ?? "honglou-chaojia";
const pg = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL });
const driver = neo4j.driver(
  process.env.SKOOB_NEO4J_URI,
  neo4j.auth.basic(process.env.SKOOB_NEO4J_USER ?? "neo4j", process.env.SKOOB_NEO4J_PASSWORD),
);
const s = driver.session();
const n = async (cypher) => {
  const r = await s.run(cypher, { g: SLUG });
  const v = r.records[0]?.get(0);
  return typeof v === "number" ? v : (v?.toNumber?.() ?? 0);
};

const cat = (await pg.query(
  `SELECT stage, deconstruction_status ds, agent_count, graph_id, source_blob_key,
          failed_stage, failed_reason, audit_report FROM book_catalog WHERE slug=$1`, [SLUG])).rows[0] ?? {};
const asset = (await pg.query(
  `SELECT lifecycle, origin, blob_key, agent_count FROM asset WHERE type='book' AND slug=$1`, [SLUG])).rows[0] ?? {};

const rows = [
  ["Graph 节点",        await n(`MATCH (g:Graph {graph_id:$g}) RETURN count(g)`)],
  ["EntityType 本体",   await n(`MATCH (:Graph {graph_id:$g})-[:HAS_TYPE]->(t:EntityType) RETURN count(t)`)],
  ["RelationType 本体", await n(`MATCH (:Graph {graph_id:$g})-[:HAS_RELTYPE]->(t:RelationType) RETURN count(t)`)],
  ["Chapter 节点",      await n(`MATCH (:Graph {graph_id:$g})-[:HAS_CHAPTER]->(c:Chapter) RETURN count(c)`)],
  ["  其中有摘要",      await n(`MATCH (:Graph {graph_id:$g})-[:HAS_CHAPTER]->(c:Chapter) WHERE c.summary IS NOT NULL AND c.summary <> '' RETURN count(c)`)],
  ["Volume 节点",       await n(`MATCH (:Graph {graph_id:$g})-[:HAS_VOLUME]->(v:Volume) RETURN count(v)`)],
  ["Cycle 节点",        await n(`MATCH (:Graph {graph_id:$g})-[:HAS_CYCLE]->(c:Cycle) RETURN count(c)`)],
  ["  COVERS 覆盖章数", await n(`MATCH (:Cycle {graph_id:$g})-[:COVERS]->(c:Chapter) RETURN count(DISTINCT c)`)],
  ["Outline 大纲",      await n(`MATCH (:Graph {graph_id:$g})-[:HAS_OUTLINE]->(o:Outline) RETURN count(o)`)],
  ["Entity 实体",       await n(`MATCH (:Graph {graph_id:$g})-[:HAS_ENTITY]->(e:Entity) RETURN count(e)`)],
  ["  14 字段完整",     await n(`MATCH (:Graph {graph_id:$g})-[:HAS_ENTITY]->(e:Entity) WHERE e.persona<>'' AND e.goal<>'' AND e.conflict<>'' AND e.abilities<>'' RETURN count(e)`)],
  ["实体之间的边",      await n(`MATCH (:Entity {graph_id:$g})-[r]->(:Entity {graph_id:$g}) RETURN count(r)`)],
  ["Setting 设定",      await n(`MATCH (s:Setting) WHERE s.source='deconstruction' RETURN count(s)`)],
];

console.log(`\n=== 图谱落地 (graph_id=${SLUG}) ===`);
for (const [k, v] of rows) console.log(`  ${k.padEnd(20, "　")} ${v}`);

const edges = await s.run(`MATCH (a:Entity {graph_id:$g})-[r]->(b:Entity {graph_id:$g})
                           RETURN type(r) AS t, count(*) AS c ORDER BY c DESC`, { g: SLUG });
if (edges.records.length) {
  console.log("  边类型分布：" + edges.records.map((r) => `${r.get("t")}×${r.get("c").toNumber()}`).join("  "));
}
const ents = await s.run(`MATCH (:Graph {graph_id:$g})-[:HAS_ENTITY]->(e:Entity)
                          RETURN e.name AS name ORDER BY coalesce(e.plot_weight,0) DESC LIMIT 12`, { g: SLUG });
if (ents.records.length) console.log("  专家团：" + ents.records.map((r) => r.get("name")).join("、"));

console.log(`\n=== PG ===`);
console.log(`  书目 stage=${cat.stage} status=${cat.ds} 专家团=${cat.agent_count}`);
console.log(`  模板 lifecycle=${asset.lifecycle} origin=${asset.origin} blob=${asset.blob_key ? "有" : "无"}`);
if (cat.failed_stage) console.log(`  失败于 ${cat.failed_stage}：${cat.failed_reason}`);

if (cat.audit_report) {
  const rep = cat.audit_report;
  console.log(`\n=== 验收报告（${rep.passed ? "通过" : "未通过"}）===`);
  for (const r of rep.results ?? []) {
    console.log(`  ${r.ok ? "✓" : "✗"} [${r.master}] ${r.title}  期望 ${r.expected} / 实际 ${r.actual}`);
  }
}
await s.close(); await driver.close(); await pg.end();
