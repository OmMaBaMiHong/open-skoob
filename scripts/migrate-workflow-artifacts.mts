/**
 * 把两个磁盘产物根搬进对象存储 + workflow_artifact 表。
 *
 *   .skoob/workflows/artifacts/<workflowId>/<stepId>/<file>   创作七步
 *   .skoob/workflow-artifacts/<workflowId>/<stepId>/<file>    天王索引
 *
 * 同一个 ArtifactStore 两个根，同一个概念两处落地——搬完合成一处。
 *
 * 用法：npm run workflow:migrate [-- --dry]
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  putWorkflowArtifact, workflowArtifactKey, isWorkflowArtifactStoreEnabled,
} from "../packages/core/dist/db/index.js";

const dry = process.argv.includes("--dry");
const root = process.cwd();
const ROOTS = [
  join(root, ".skoob", "workflows", "artifacts"),
  join(root, ".skoob", "workflow-artifacts"),
];

if (!isWorkflowArtifactStoreEnabled()) {
  console.error("对象存储没配上，先看 .env 的 SKOOB_S3_*");
  process.exit(1);
}

/** 目录形状固定：<workflowId>/<stepId>/<相对路径>，深度可以超过三层。 */
async function walk(dir: string, prefix: string[] = []): Promise<Array<{ rel: string[]; full: string }>> {
  const out: Array<{ rel: string[]; full: string }> = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const full = join(dir, name);
    const info = await stat(full).catch(() => null);
    if (!info) continue;
    if (info.isDirectory()) out.push(...await walk(full, [...prefix, name]));
    else out.push({ rel: [...prefix, name], full });
  }
  return out;
}

let moved = 0, skipped = 0, bytes = 0;
for (const base of ROOTS) {
  const files = await walk(base);
  if (files.length === 0) { console.log(`（空）${base}`); continue; }
  console.log(`\n${base}：${files.length} 个文件`);
  for (const { rel, full } of files) {
    // 少于三段说明不是 <workflowId>/<stepId>/<file> 的形状，跳过而不是猜。
    if (rel.length < 3) { console.warn(`  ? 形状不对，跳过：${rel.join("/")}`); skipped++; continue; }
    const [workflowId, stepId, ...tail] = rel as [string, string, ...string[]];
    const relativePath = tail.join("/");
    const content = await readFile(full);
    bytes += content.byteLength;
    if (dry) { moved++; continue; }
    await putWorkflowArtifact({
      workflowId, stepId,
      // 产物 id 在事件里，磁盘上没有——用步骤名兜底，够定位就行。
      artifactId: `${stepId}-result`,
      kind: "migrated",
      schemaVersion: 1,
      objectKey: workflowArtifactKey(workflowId, stepId, relativePath),
      bytes: new Uint8Array(content),
    });
    moved++;
  }
}

console.log(`\n${dry ? "待搬" : "已搬"} ${moved} 个产物 / ${(bytes / 1024).toFixed(0)} KB，跳过 ${skipped} 个。`);
if (dry) console.log("真搬去掉 --dry。");

/* ── 第二步：把事件里的本机绝对路径改写成对象键 ────────────────────
 *
 * 103 条 `step.output-written` 事件里，每个产物记的是
 *   "path": "/Users/…/.skoob/workflows/artifacts/<wf>/<step>/intent.json"
 * 换台机器全都指向不存在的文件。产物本体刚搬进对象存储了，事件里那份引用
 * 也得跟着改，否则这些工作流一读就抛（projection 只认 key）。
 */
const { query } = await import("../packages/core/dist/db/index.js");
const events = await query<{ event_id: string; data_json: string }>(
  `SELECT event_id, data_json FROM workflow_events WHERE data_json LIKE '%"path"%'`, [],
);
let rewritten = 0, unresolved = 0;
for (const ev of events) {
  let data: { artifacts?: Array<Record<string, unknown>> };
  try { data = JSON.parse(ev.data_json); } catch { continue; }
  if (!Array.isArray(data.artifacts)) continue;

  let touched = false;
  for (const a of data.artifacts) {
    if (typeof a.path !== "string" || typeof a.workflowId !== "string" || typeof a.stepId !== "string") continue;
    const marker = `/${a.workflowId}/${a.stepId}/`;
    const at = a.path.indexOf(marker);
    if (at < 0) { unresolved++; continue; }
    a.key = workflowArtifactKey(a.workflowId, a.stepId, a.path.slice(at + marker.length));
    delete a.path;
    touched = true;
  }
  if (!touched) continue;
  rewritten++;
  if (!dry) {
    await query(`UPDATE workflow_events SET data_json = $2 WHERE event_id = $1`,
      [ev.event_id, JSON.stringify(data)]);
  }
}
console.log(`事件改写：${dry ? "待改" : "已改"} ${rewritten} 条，${unresolved} 个产物的路径推不出键（保持原样）。`);
