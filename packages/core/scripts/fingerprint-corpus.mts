/**
 * 文学腔指纹的语料校准 —— 算出人类小说各项指标的 p50 / p95 / max，
 * 以及本项目 AI 章节的分布，打印单指标 AUC，给 FINGERPRINT_BAND 定上界。
 *
 * 用法（仓库根目录）：
 *   pnpm --filter @skoob/core exec tsx scripts/fingerprint-corpus.mts \
 *     --human ".skoob/tianwang/sources/*\/canonical/*.txt" \
 *     --ai    ".skoob/workflows/artifacts/*\/chapter_write-*\/chapter_write-*.json"
 *
 * 人类文本按 2300 字切块（≈一章）；AI 侧直接取 artifact 的 content 字段。
 */
import { readFileSync } from "node:fs";
import { globSync } from "node:fs";
import { analyzeFingerprint, FINGERPRINT_BAND } from "../src/story/deai/fingerprint.js";
import { rocAuc } from "../src/story/deai/calibrate.js";

function arg(name: string): string[] {
  const out: string[] = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === `--${name}` && argv[i + 1]) out.push(argv[i + 1]!);
  }
  return out;
}

function percentile(v: number[], p: number): number {
  if (v.length === 0) return 0;
  const s = [...v].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.round((s.length - 1) * p)));
  return s[idx]!;
}

const humanFiles = arg("human").flatMap((g) => globSync(g));
const aiFiles = arg("ai").flatMap((g) => globSync(g));
if (humanFiles.length === 0 || aiFiles.length === 0) {
  console.error(`需要 --human 与 --ai（human=${humanFiles.length}, ai=${aiFiles.length}）`);
  process.exit(1);
}

const CHUNK = 2300;
const humanChunks: string[] = [];
for (const f of humanFiles) {
  const text = readFileSync(f, "utf-8");
  for (let i = 0; i + CHUNK <= text.length; i += CHUNK) humanChunks.push(text.slice(i, i + CHUNK));
}
const aiTexts: string[] = [];
for (const f of aiFiles) {
  try {
    const j = JSON.parse(readFileSync(f, "utf-8")) as { content?: string };
    if (typeof j.content === "string" && j.content.length > 800) aiTexts.push(j.content);
  } catch { /* skip */ }
}
console.log(`human chunks=${humanChunks.length} (${humanFiles.length} files)  ai chapters=${aiTexts.length}`);

const humanM = humanChunks.map((t) => analyzeFingerprint(t)).filter((r) => r.measurable);
const aiM = aiTexts.map((t) => analyzeFingerprint(t)).filter((r) => r.measurable);

console.log("\n指标 | 人类 p50 / p95 / max | AI p05 / p50 / p95 | AUC | 现上界");
for (const band of FINGERPRINT_BAND) {
  const h = humanM.map((r) => r.metrics.find((m) => m.id === band.id)!.value);
  const a = aiM.map((r) => r.metrics.find((m) => m.id === band.id)!.value);
  const auc = rocAuc(a, h);
  console.log(
    `${band.label.padEnd(8)} | ${percentile(h, 0.5).toFixed(2)} / ${percentile(h, 0.95).toFixed(2)} / ${Math.max(...h).toFixed(2)}`
    + ` | ${percentile(a, 0.05).toFixed(2)} / ${percentile(a, 0.5).toFixed(2)} / ${percentile(a, 0.95).toFixed(2)}`
    + ` | ${auc.toFixed(3)} | ${band.high}`,
  );
}

// 综合：越界项数分布
const hOut = humanM.map((r) => r.outOfBand);
const aOut = aiM.map((r) => r.outOfBand);
console.log(`\n越界项数  人类 p50/p95 = ${percentile(hOut, 0.5)}/${percentile(hOut, 0.95)}   AI p05/p50 = ${percentile(aOut, 0.05)}/${percentile(aOut, 0.5)}   AUC=${rocAuc(aOut, hOut).toFixed(3)}`);
for (const k of [1, 2, 3]) {
  const fp = hOut.filter((n) => n >= k).length / hOut.length;
  const tp = aOut.filter((n) => n >= k).length / aOut.length;
  console.log(`  阈值 ≥${k} 项越界：人类误伤 ${(fp * 100).toFixed(1)}%  AI 命中 ${(tp * 100).toFixed(1)}%`);
}
const hS = humanM.map((r) => r.strongOutOfBand);
const aS = aiM.map((r) => r.strongOutOfBand);
console.log(`\n强指纹越界项数  AUC=${rocAuc(aS, hS).toFixed(3)}`);
for (const k of [1, 2, 3]) {
  const fp = hS.filter((n) => n >= k).length / hS.length;
  const tp = aS.filter((n) => n >= k).length / aS.length;
  console.log(`  阈值 ≥${k} 项强指纹越界：人类误伤 ${(fp * 100).toFixed(1)}%  AI 命中 ${(tp * 100).toFixed(1)}%`);
}
