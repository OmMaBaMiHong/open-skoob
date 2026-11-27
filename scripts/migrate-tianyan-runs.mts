/**
 * 把 .skoob/tianyan-runs/<simId>/ 里该留的东西搬进 tianyan_run 表。
 *
 * 搬：trajectory.json / run_state.json / director_events*.json / world-guidance.md
 * 不搬：<platform>.db（SQLite）与逐轮日志——那是仿真跑起来要用的临时工作区，
 *       跑完就没用了。搬完整个目录可以删。
 *
 * 归属：历史运行没有主人（那时数据层就没这个字段），owner 留空 = 平台级，
 * 人人可读。新跑的运行由 server.ts 在起点登记时认主。
 *
 * 用法：npm run tianyan:migrate [-- --dry]
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { beginTianyanRun, saveTianyanRun, readTianyanRun } from "../packages/core/dist/db/index.js";

const dry = process.argv.includes("--dry");
const root = join(process.cwd(), ".skoob", "tianyan-runs");

const json = async (dir: string, name: string): Promise<Record<string, unknown> | undefined> => {
  const raw = await readFile(join(dir, name), "utf-8").catch(() => "");
  if (!raw.trim()) return undefined;
  try { return JSON.parse(raw) as Record<string, unknown>; } catch { return undefined; }
};

const entries = await readdir(root).catch(() => [] as string[]);
let moved = 0;
for (const runId of entries) {
  const dir = join(root, runId);
  if (!(await stat(dir).catch(() => null))?.isDirectory()) continue;

  const trajectory = await json(dir, "trajectory.json");
  const runState = await json(dir, "run_state.json");
  const guidance = await readFile(join(dir, "world-guidance.md"), "utf-8").catch(() => "");
  let events: unknown[] | undefined;
  for (const name of ["director_events_history.json", "director_events.json"]) {
    const parsed = await readFile(join(dir, name), "utf-8").catch(() => "");
    if (!parsed.trim()) continue;
    try {
      const v = JSON.parse(parsed) as unknown;
      if (Array.isArray(v)) { events = v; break; }
    } catch { /* 坏 JSON 跳过 */ }
  }

  const bits = [
    trajectory ? "轨迹" : null, runState ? "进度" : null,
    events ? `导演事件 ${events.length}` : null, guidance ? "世界导引" : null,
  ].filter(Boolean);
  console.log(`${runId}：${bits.length ? bits.join(" · ") : "（没有可留的东西）"}`);
  if (bits.length === 0 || dry) { if (bits.length) moved++; continue; }

  await beginTianyanRun({ runId, ownerUserId: null, bookId: "", stage: "" });
  await saveTianyanRun({
    runId,
    status: String(runState?.runner_status ?? "") === "completed" ? "completed" : "failed",
    ...(trajectory ? { trajectory } : {}),
    ...(runState ? { runState } : {}),
    ...(events ? { directorEvents: events } : {}),
    ...(guidance ? { guidance } : {}),
  });
  moved++;
}

console.log(`\n${dry ? "待搬" : "已搬"} ${moved} 次运行。`);
if (!dry && moved > 0) {
  const back = await readTianyanRun(entries[0]!);
  console.log(`回读校验：${entries[0]} → 轨迹 ${back?.trajectory ? "在" : "缺"}，进度 ${back?.runState ? "在" : "缺"}`);
}
