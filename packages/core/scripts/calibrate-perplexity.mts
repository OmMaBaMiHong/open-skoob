/**
 * Research-only PPL feature fit. This CLI does not create a release-qualified calibration.
 * Full Unicode segments match the online detector; all segments are scored or the run fails.
 * Reproducible held-out training/evaluation lives in scripts/deai-training/.
 *
 *   pnpm --filter @skoob/core calibrate:ppl -- --research-only \
 *     --scorer-url http://127.0.0.1:8129/v1 --scorer-model Qwen/Qwen2.5-0.5B \
 *     --human ./corpus/human/*.txt --ai ./corpus/ai/*.txt --out ./calibration/research.json
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
import { glob } from "node:fs/promises";
import {
  fitCalibration, featureSeparability, scoreText, splitDetectionText, DETECTION_SEGMENTATION_VERSION,
  type LabeledSample, type PerplexityCalibration,
} from "@skoob/tiangong";

interface Args {
  scorerUrl: string;
  scorerModel: string;
  apiKey?: string;
  human: string[];
  ai: string[];
  out: string;

}

function parseArgs(argv: ReadonlyArray<string>): Args {
  if (!argv.includes("--research-only")) {
    throw new Error("此 CLI 仅拟合研究基线，请显式传 --research-only；商用训练与独立评测见 scripts/deai-training/。训练集指标不能作为上线准确率。");
  }
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const getAll = (name: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < argv.length; i += 1) {
      if (argv[i] !== `--${name}`) continue;
      for (let j = i + 1; j < argv.length && !argv[j]!.startsWith("--"); j += 1) out.push(argv[j]!);
    }
    return out;
  };
  const scorerUrl = get("scorer-url");
  const scorerModel = get("scorer-model");
  const out = get("out");
  if (!scorerUrl || !scorerModel || !out) {
    throw new Error("必填：--scorer-url --scorer-model --out（另需 --human 与 --ai 各若干文件）");
  }
  return {
    scorerUrl, scorerModel, out,
    ...(get("api-key") ? { apiKey: get("api-key")! } : {}),
    human: getAll("human"),
    ai: getAll("ai"),

  };
}

async function expand(patterns: ReadonlyArray<string>): Promise<string[]> {
  const files: string[] = [];
  for (const p of patterns) {
    if (p.includes("*")) {
      for await (const f of glob(p)) files.push(f);
    } else files.push(p);
  }
  return files;
}

let scoringBinding: PerplexityCalibration["scoring"];

async function collect(
  patterns: ReadonlyArray<string>, isAi: boolean, args: Args,
): Promise<LabeledSample[]> {
  const files = await expand(patterns);
  const samples: LabeledSample[] = [];
  for (const file of files) {
    const text = await readFile(file, "utf-8");
    const corpus = createHash("sha256").update(resolve(file)).digest("hex");
    for (const segment of splitDetectionText(text)) {
      try {
        const result = await scoreText(segment.text, {
          baseUrl: args.scorerUrl, model: args.scorerModel,
          ...(args.apiKey ? { apiKey: args.apiKey } : {}),
        });
        if (result.coverage?.coverage !== 1) throw new Error("全文覆盖未验证，不能加入标定数据");
        const { modelRevision, featureVersion, contextWindow, stride } = result.coverage;
        const binding = { modelRevision, featureVersion, contextWindow, stride, segmentationVersion: DETECTION_SEGMENTATION_VERSION };
        if (scoringBinding && JSON.stringify(scoringBinding) !== JSON.stringify(binding)) throw new Error("打分版本在收集期间改变，拒绝混合特征");
        scoringBinding = binding;
        samples.push({ isAi, scores: result.tokens, corpus });
        process.stdout.write(".");
      } catch (error) {
        process.stdout.write("x");
        throw new Error(`语料计分未完成，停止拟合：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  process.stdout.write("\n");
  return samples;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  console.log(`打分模型 ${args.scorerModel} @ ${args.scorerUrl}`);

  console.log("取人写语料 logprob…");
  const human = await collect(args.human, false, args);
  console.log("取 AI 语料 logprob…");
  const ai = await collect(args.ai, true, args);
  const samples = [...human, ...ai];
  console.log(`\n样本：人写 ${human.length} / AI ${ai.length}`);
  if (Math.min(human.length, ai.length) < 30) {
    console.warn("⚠️  每类建议 ≥30 块，否则拟合出来的概率只能当参考（产物里会带 warning）。");
  }

  console.log("\n单特征可分性（先看有没有信号）:");
  for (const r of featureSeparability(samples)) {
    const bar = "█".repeat(Math.round((r.auc - 0.5) * 40));
    console.log(`  ${r.feature.padEnd(20)} AUC=${r.auc.toFixed(3)} ${bar}`);
  }

  const fitted = fitCalibration(samples, { modelId: args.scorerModel });
  const calibration = { ...fitted, scoring: scoringBinding, provenance: { ...fitted.provenance,
    validation: { heldOut: false, humanDocuments: 0, aiDocuments: 0, releasePassed: false },
  } };
  console.log(`\n拟合完成：accuracy=${(calibration.provenance.accuracy * 100).toFixed(1)}% `
    + `AUC=${calibration.provenance.auc.toFixed(3)}`);
  console.log("⚠️  以上是**训练集**指标，样本少时偏乐观。要真实评估请留出独立测试集。");

  await mkdir(dirname(args.out), { recursive: true });
  await writeFile(args.out, `${JSON.stringify(calibration, null, 2)}\n`, "utf-8");
  console.log(`已写入 ${args.out}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
