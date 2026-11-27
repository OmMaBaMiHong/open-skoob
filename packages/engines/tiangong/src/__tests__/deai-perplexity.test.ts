/**
 * 困惑度检测的纯计算部分。
 *
 * 这块要拿去卖 API，数值口径必须锁死：算错一个符号，对外输出的就是一个
 * 看起来很专业、实际是反的概率。
 */
import { describe, it, expect } from "vitest";
import {
  computePerplexityFeatures, scorePerplexity, PERPLEXITY_WINDOW,
  MIN_TOKENS_FOR_VERDICT, MIN_CALIBRATION_SAMPLES_PER_CLASS,
  type TokenScore, type PerplexityCalibration,
} from "../perplexity.js";
import { parseTokenScores } from "../perplexity-scorer.js";
import { fitCalibration, rocAuc, featureSeparability, type LabeledSample } from "../calibrate.js";

const tok = (logprob: number, rank: number | null = null): TokenScore => ({ token: "x", logprob, rank });
/** 生成 n 个 logprob 固定为 v 的 token。 */
const flat = (n: number, v: number, rank: number | null = null) => Array.from({ length: n }, () => tok(v, rank));

describe("computePerplexityFeatures", () => {
  it("困惑度 = exp(-平均 logprob)", () => {
    const f = computePerplexityFeatures(flat(64, -2));
    expect(f.meanLogprob).toBeCloseTo(-2, 6);
    expect(f.perplexity).toBeCloseTo(Math.exp(2), 4);
  });

  it("全等的 logprob 序列 burstiness 为 0", () => {
    expect(computePerplexityFeatures(flat(64, -2)).logprobStd).toBeCloseTo(0, 9);
  });

  it("忽高忽低的序列 burstiness 明显更大 —— 这是人机差异的核心量", () => {
    const even = computePerplexityFeatures(flat(64, -3));
    const bursty = computePerplexityFeatures(
      Array.from({ length: 64 }, (_, i) => tok(i % 2 === 0 ? -0.5 : -5.5)),
    );
    expect(bursty.logprobStd).toBeGreaterThan(even.logprobStd);
    expect(bursty.logprobStd).toBeCloseTo(2.5, 6);
  });

  it("非有限的 logprob 被剔除，不参与统计", () => {
    const f = computePerplexityFeatures([tok(-1), tok(Number.NaN), tok(-3), tok(Number.NEGATIVE_INFINITY)]);
    expect(f.tokenCount).toBe(2);
    expect(f.meanLogprob).toBeCloseTo(-2, 6);
  });

  it("空输入不炸，回一个中性结果", () => {
    const f = computePerplexityFeatures([]);
    expect(f.tokenCount).toBe(0);
    expect(f.perplexity).toBe(1);
    expect(f.top1Rate).toBeNull();
  });

  it("分窗统计：各窗一致时窗间标准差为 0，前后差异大时显著 > 0", () => {
    const uniform = computePerplexityFeatures(flat(PERPLEXITY_WINDOW * 4, -3));
    expect(uniform.windowPerplexityStd).toBeCloseTo(0, 6);
    const swing = computePerplexityFeatures([
      ...flat(PERPLEXITY_WINDOW * 2, -1),
      ...flat(PERPLEXITY_WINDOW * 2, -5),
    ]);
    expect(swing.windowPerplexityStd).toBeGreaterThan(10);
    expect(swing.maxWindowPerplexity).toBeGreaterThan(uniform.maxWindowPerplexity);
  });

  it("不足一窗时退化成整段一个窗口，而不是没有窗口", () => {
    const f = computePerplexityFeatures(flat(10, -2));
    expect(f.windowPerplexityStd).toBe(0);
    expect(f.maxWindowPerplexity).toBeCloseTo(Math.exp(2), 4);
  });

  it("rank=null 的位置计入 top1Rate 分母 —— 它们是「排在 top-k 外」，不是「不知道」", () => {
    // 50 个 rank=1 + 50 个 top-k 外 → 真实首选命中率是 50%，不是 100%。
    expect(computePerplexityFeatures([...flat(50, -2, 1), ...flat(50, -2, null)]).top1Rate)
      .toBeCloseTo(0.5, 6);
    expect(computePerplexityFeatures([...flat(80, -2, 1), ...flat(20, -2, null)]).top1Rate)
      .toBeCloseTo(0.8, 6);
  });

  it("rank 覆盖率低于一半时 meanLogRank 作废（剩下的样本已被选择偏倚）", () => {
    expect(computePerplexityFeatures([...flat(40, -2, 1), ...flat(60, -2, null)]).meanLogRank).toBeNull();
    expect(computePerplexityFeatures([...flat(60, -2, 1), ...flat(40, -2, null)]).meanLogRank)
      .toBeCloseTo(0, 6);
  });

  it("后端完全没给 rank 时，排名类特征全为 null", () => {
    const f = computePerplexityFeatures(flat(100, -2, null));
    expect(f.top1Rate).toBeNull();
    expect(f.topKRate).toBeNull();
    expect(f.meanLogRank).toBeNull();
  });

  it("困惑度封顶，单个极端 token 不会把结果顶到无穷", () => {
    expect(computePerplexityFeatures(flat(64, -50)).perplexity).toBeLessThanOrEqual(1e4);
  });
});

describe("parseTokenScores：三种后端返回形状", () => {
  it("legacy tokens/token_logprobs，首 token 的 null 被跳过", () => {
    const out = parseTokenScores({
      tokens: ["人", "类", "的"],
      token_logprobs: [null, -1.5, -2.5],
      top_logprobs: [null, { "类": -1.5, "间": -3 }, { "地": -0.5, "的": -2.5 }],
    }, null);
    expect(out.map((t) => t.token)).toEqual(["类", "的"]);
    expect(out[0]!.rank).toBe(1);   // 「类」是首选
    expect(out[1]!.rank).toBe(2);   // 「的」排第二
  });

  it("拒绝只有生成 token 的 chat content[]", () => {
    const out = parseTokenScores({
      content: [
        { token: "这是", logprob: -3.08, top_logprobs: [{ token: "这是", logprob: -3.08 }, { token: "这", logprob: -3.19 }] },
      ],
    }, null);
    expect(out).toEqual([]);
  });

  it("vLLM prompt_logprobs：用自带的 rank，首位 null 跳过", () => {
    const out = parseTokenScores(null, [
      null,
      { "100": { logprob: -1.2, rank: 1, decoded_token: "类" }, "200": { logprob: -2.0, rank: 2, decoded_token: "间" } },
      { "300": { logprob: -4.5, rank: 7, decoded_token: "的" }, "400": { logprob: -0.5, rank: 1, decoded_token: "地" } },
    ], [1, 100, 300]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ token: "类", rank: 1 });
    // 实际输入是 rank=7 的“的”，绝不能取 rank=1 的候选“地”。
    expect(out[1]).toMatchObject({ token: "的", rank: 7, logprob: -4.5 });
  });

  it("实际 token 不在 top-k 里时 rank 为 null，不能瞎猜成 k+1", () => {
    const out = parseTokenScores({
      tokens: ["甲", "乙"],
      token_logprobs: [null, -9.9],
      top_logprobs: [null, { "丙": -0.5, "丁": -1.5 }],
    }, null);
    expect(out[0]!.rank).toBeNull();
  });

  it("都没有时返回空数组（调用方据此报后端不支持）", () => {
    expect(parseTokenScores(null, null)).toEqual([]);
    expect(parseTokenScores({}, null)).toEqual([]);
  });
});

describe("scorePerplexity", () => {
  const cal: PerplexityCalibration = {
    modelId: "test-model",
    scoring: { modelRevision: "fixed", featureVersion: "full-token-v2", contextWindow: 1024, stride: 768, segmentationVersion: "unicode-1200-tail300-v1" },
    featureMean: { meanLogprob: -3, logprobStd: 3, windowPerplexityStd: 30, top1Rate: 0.4, meanLogRank: 0.3 },
    featureStd: { meanLogprob: 0.2, logprobStd: 0.1, windowPerplexityStd: 8, top1Rate: 0.03, meanLogRank: 0.04 },
    intercept: 0,
    weights: { meanLogprob: 0, logprobStd: -1, windowPerplexityStd: 0, top1Rate: 0, meanLogRank: 0 },
    provenance: {
      validation: { heldOut: true, humanDocuments: 2000, aiDocuments: 2000, releasePassed: true },
      humanSamples: 60, aiSamples: 60, humanCorpus: ["h"], aiCorpus: ["a"],
      accuracy: 0.95, auc: 0.99, fittedAt: "2026-09-03T00:00:00.000Z",
    },
  };

  it("没有标定就不给概率 —— 宁可不给数，也不编一个", () => {
    const v = scorePerplexity(computePerplexityFeatures(flat(200, -3)), null);
    expect(v.aiProbability).toBeNull();
    expect(v.calibrationWarning).toContain("没有标定");
  });

  it("burstiness 越低 → AI 概率越高（权重为负，方向不能反）", () => {
    const even = scorePerplexity(computePerplexityFeatures(flat(200, -3)), cal, "test-model", cal.scoring);
    const bursty = scorePerplexity(
      computePerplexityFeatures(Array.from({ length: 200 }, (_, i) => tok(i % 2 === 0 ? -0.5 : -5.5))),
      cal, "test-model", cal.scoring,
    );
    expect(even.aiProbability!).toBeGreaterThan(bursty.aiProbability!);
  });

  it("打分模型和标定模型对不上时不给概率（困惑度是模型相关的）", () => {
    const v = scorePerplexity(computePerplexityFeatures(flat(200, -3)), cal, "另一个模型");
    expect(v.aiProbability).toBeNull();
    expect(v.calibrationMismatch).toBe(true);
    expect(v.calibrationWarning).toContain("重新标定");
  });

  it("token 太少标记 lowConfidence", () => {
    expect(scorePerplexity(computePerplexityFeatures(flat(MIN_TOKENS_FOR_VERDICT - 1, -3)), cal, "test-model", cal.scoring).lowConfidence).toBe(true);
    expect(scorePerplexity(computePerplexityFeatures(flat(MIN_TOKENS_FOR_VERDICT + 1, -3)), cal, "test-model", cal.scoring).lowConfidence).toBe(false);
  });

  it("标定集单薄时带告警", () => {
    const thin: PerplexityCalibration = {
      ...cal,
      provenance: { ...cal.provenance, aiSamples: MIN_CALIBRATION_SAMPLES_PER_CLASS - 1 },
    };
    const v = scorePerplexity(computePerplexityFeatures(flat(200, -3)), thin, "test-model", cal.scoring);
    expect(v.aiProbability).toBeNull();       // 样本不足必须弃权
    expect(v.calibrationWarning).toContain("单薄"); // 但把底交代清楚
  });
});

describe("fitCalibration", () => {
  /** AI 侧：平稳低 burstiness；人类侧：忽高忽低。 */
  const sample = (isAi: boolean, seed: number): LabeledSample => ({
    isAi,
    corpus: isAi ? "ai" : "human",
    scores: Array.from({ length: 200 }, (_, i) =>
      tok(isAi ? -3 + ((i + seed) % 3) * 0.05 : -3 + ((i + seed) % 7) * 0.8, 1)),
  });
  const balanced = [
    ...Array.from({ length: 20 }, (_, i) => sample(true, i)),
    ...Array.from({ length: 20 }, (_, i) => sample(false, i)),
  ];

  it("能把可分的两类学出来，并如实报告 accuracy / AUC", () => {
    const cal = fitCalibration(balanced, { modelId: "m" });
    expect(cal.provenance.auc).toBeGreaterThan(0.9);
    expect(cal.provenance.accuracy).toBeGreaterThan(0.9);
    expect(cal.provenance.humanSamples).toBe(20);
    expect(cal.provenance.aiSamples).toBe(20);
    expect(cal.modelId).toBe("m");
  });

  it("类别不平衡时默认按 balanced 加权 —— 否则少数类会被先验压死", () => {
    const skewed = [...Array.from({ length: 2 }, (_, i) => sample(true, i)),
      ...Array.from({ length: 60 }, (_, i) => sample(false, i))];
    const weighted = fitCalibration(skewed, { modelId: "m" });
    const unweighted = fitCalibration(skewed, { modelId: "m", classWeight: "none" });
    // Fitting can run for research; training-set separation is never release qualification.
    expect(weighted.weights).not.toEqual(unweighted.weights);
    expect(scorePerplexity(computePerplexityFeatures(sample(true, 0).scores), weighted, "m").aiProbability).toBeNull();
  });

  it("正负样本缺一不可", () => {
    expect(() => fitCalibration(
      Array.from({ length: 10 }, (_, i) => sample(true, i)), { modelId: "m" },
    )).toThrow(/同时有/);
  });

  it("样本太少直接拒绝，不给一个假的标定", () => {
    expect(() => fitCalibration([sample(true, 0), sample(false, 0)], { modelId: "m" })).toThrow(/太少/);
  });

  it("featureSeparability 报每个特征的单特征 AUC（≥0.5，方向无关）", () => {
    const rep = featureSeparability(balanced);
    expect(rep.every((r) => r.auc >= 0.5)).toBe(true);
    expect(rep.find((r) => r.feature === "logprobStd")!.auc).toBeGreaterThan(0.9);
  });
});

describe("rocAuc", () => {
  it("完全可分 = 1，完全反向 = 0，同分 = 0.5", () => {
    expect(rocAuc([3, 4, 5], [0, 1, 2])).toBe(1);
    expect(rocAuc([0, 1, 2], [3, 4, 5])).toBe(0);
    expect(rocAuc([1, 1], [1, 1])).toBe(0.5);
  });
  it("空输入退化成 0.5，不炸", () => {
    expect(rocAuc([], [1])).toBe(0.5);
  });
});
