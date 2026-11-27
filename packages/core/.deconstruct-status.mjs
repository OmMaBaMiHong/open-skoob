import { Pool } from "pg";
const p = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL });
const slug = "honglou-chaojia";
const wf = "deconstruct-source-honglou-01";

const cat = (await p.query(
  `SELECT stage, stage_done, stage_total, deconstruction_status ds, failed_stage,
          failed_reason, agent_count, graph_id, source_blob_key
     FROM book_catalog WHERE slug=$1`, [slug])).rows[0];

const ev = (await p.query(
  `SELECT type, count(*) c FROM workflow_events WHERE workflow_id=$1 GROUP BY 1 ORDER BY 2 DESC`, [wf])).rows;
const last = (await p.query(
  `SELECT type, data_json, occurred_at FROM workflow_events WHERE workflow_id=$1
    ORDER BY sequence DESC LIMIT 3`, [wf])).rows;

console.log(`书目：stage=${cat?.stage} ${cat?.stage_done}/${cat?.stage_total} (${cat?.ds}) 专家团=${cat?.agent_count}`);
if (cat?.failed_stage) console.log(`  失败于 ${cat.failed_stage}：${String(cat.failed_reason).slice(0, 200)}`);
console.log("事件：" + ev.map((r) => `${r.type}×${r.c}`).join("  "));
for (const e of last.reverse()) {
  let d = {};
  try { d = JSON.parse(e.data_json); } catch { /* ignore */ }
  const step = d.stepId ?? d.step?.id ?? "";
  const err = d.error ? ` err=${String(d.error).slice(0, 160)}` : "";
  console.log(`  ${e.occurred_at.slice(11, 19)} ${e.type} ${step}${err}`);
}
await p.end();
