/**
 * 把 .skoob/deai-scorer.json + calibration/*.json 灌进 deai_scorer 表。
 *
 * 一次性搬运：配置与标定原来分处两地（换模型忘了换标定不会报错，只会给出
 * 一个刻度错了的 AIGC 值）。灌完这两个文件就可以删了。
 *
 * 用法：npm run deai:seed [-- --dry]
 */
import { readFile } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { readDeaiScorer, saveDeaiScorer } from "../packages/core/dist/db/index.js";

const dry = process.argv.includes("--dry");
const root = process.cwd();

const raw = await readFile(join(root, ".skoob", "deai-scorer.json"), "utf-8").catch(() => "");
if (!raw.trim()) {
  console.log("没有 .skoob/deai-scorer.json，无事可做。");
  process.exit(0);
}
const cfg = JSON.parse(raw) as {
  baseUrl?: string; model?: string; apiKey?: string;
  topLogprobs?: number; calibrationFile?: string;
};
if (!cfg.baseUrl || !cfg.model) {
  console.error("配置里缺 baseUrl 或 model，不灌。");
  process.exit(1);
}

let calibration: unknown = null;
let label = "";
if (cfg.calibrationFile) {
  const p = isAbsolute(cfg.calibrationFile) ? cfg.calibrationFile : join(root, cfg.calibrationFile);
  const calRaw = await readFile(p, "utf-8").catch(() => "");
  if (calRaw.trim()) {
    calibration = JSON.parse(calRaw);
    label = cfg.calibrationFile;
  } else {
    console.warn(`⚠ 标定文件读不到：${cfg.calibrationFile}——配置照灌，AI 概率会缺。`);
  }
}

console.log(`打分模型 ${cfg.model} @ ${cfg.baseUrl}`);
console.log(`apiKey：${cfg.apiKey ? "有（密封入库）" : "无"}　标定：${label || "无"}`);
if (dry) { console.log("\n空跑。"); process.exit(0); }

const ok = await saveDeaiScorer({
  baseUrl: cfg.baseUrl,
  model: cfg.model,
  ...(cfg.apiKey ? { apiKey: cfg.apiKey } : {}),
  ...(typeof cfg.topLogprobs === "number" ? { topLogprobs: cfg.topLogprobs } : {}),
  calibration,
  calibrationLabel: label,
});
if (!ok) { console.error("没写进去（库不可用？）"); process.exit(1); }

const back = await readDeaiScorer();
console.log(`\n回读校验：${back?.model} @ ${back?.baseUrl}，标定 ${back?.calibration ? "已入库" : "缺"}，apiKey ${back?.apiKey ? "可解密" : "无"}`);
