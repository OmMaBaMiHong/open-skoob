/**
 * 困惑度检测器的**标定** —— 把标注语料拟合成一条逻辑回归。
 *
 * 为什么必须标定、不能拍阈值：
 *
 * 1. **困惑度是模型相关的。** 换打分模型，同一段文本的 PPL 整体平移。
 *    拿 A 模型的阈值读 B 模型的困惑度，结论没有意义。
 * 2. **也是文体相关的。** 实测（Qwen2.5-0.5B 打分，人写小说 60 块 vs 本项目
 *    AI 文本 21 块）：只比**长篇叙事散文**时 `logprobStd` 的 AUC = 1.000；
 *    一旦把设定文档、仿真发言这类别的文体混进 AI 侧，AUC 掉到 0.729。
 *    原因是信息密集的短条目本来就 bursty，和人类叙事长得像。
 *    → **标定集必须与实际检测对象同文体。** 卖小说检测就用小说标定，
 *      别拿一锅混合语料拟合出来的系数去当通用检测器。
 *
 * 用法见 `scripts/calibrate-perplexity.ts`。
 */
import {
  CALIBRATION_FEATURES,
  computePerplexityFeatures,
  type CalibrationFeature,
  type PerplexityCalibration,
  type PerplexityFeatures,
  type TokenScore,
} from "./perplexity.js";

export interface LabeledSample {
  /** true = AI 生成，false = 人写。 */
  readonly isAi: boolean;
  readonly scores: ReadonlyArray<TokenScore>;
  /** 语料来源标识，写进 provenance 便于追溯。 */
  readonly corpus: string;
}

interface Vectorized {
  readonly x: ReadonlyArray<number>;
  readonly y: number;
  /** 该样本缺失的特征下标（rank 类特征在无 top_logprobs 的后端上会缺）。 */
  readonly missing: ReadonlySet<number>;
}

function featureVector(f: PerplexityFeatures): {
  x: number[]; missing: Set<number>;
} {
  const x: number[] = [];
  const missing = new Set<number>();
  CALIBRATION_FEATURES.forEach((key, i) => {
    const v = f[key];
    if (typeof v === "number" && Number.isFinite(v)) x.push(v);
    else { x.push(0); missing.add(i); }
  });
  return { x, missing };
}

function meanOf(v: ReadonlyArray<number>): number {
  return v.length === 0 ? 0 : v.reduce((a, b) => a + b, 0) / v.length;
}

function stdOf(v: ReadonlyArray<number>): number {
  if (v.length < 2) return 1;
  const m = meanOf(v);
  const s = Math.sqrt(v.reduce((acc, x) => acc + (x - m) ** 2, 0) / v.length);
  // 常数特征的 std=0 会让标准化除零；退化成 1 等于让该特征只贡献偏置。
  return s > 1e-9 ? s : 1;
}

/** ROC AUC（Mann-Whitney U）。 */
export function rocAuc(
  positives: ReadonlyArray<number>,
  negatives: ReadonlyArray<number>,
): number {
  if (positives.length === 0 || negatives.length === 0) return 0.5;
  let wins = 0;
  for (const p of positives) {
    for (const n of negatives) wins += p > n ? 1 : p === n ? 0.5 : 0;
  }
  return wins / (positives.length * negatives.length);
}

export interface FitOptions {
  readonly modelId: string;
  /** 梯度下降轮数。 */
  readonly epochs?: number;
  readonly learningRate?: number;
  /** L2 正则强度 —— 样本少时必须给，否则完全分离的特征会把权重推到无穷。 */
  readonly l2?: number;
  /**
   * 类别加权。默认 `balanced`：按类别频次的倒数加权。
   *
   * 标注语料几乎总是不平衡的（人写小说要多少有多少，AI 章节得一章一章生成）。
   * 不加权的话，60:2 这种比例会让模型直接学成「一律判人写」——实测：
   * logprobStd 完全可分、AUC=1.000，可 AI 样本的输出概率只有 0.07–0.11，
   * 因为先验把它压死了。加权后两类的总权重相等，阈值才落在有意义的位置。
   */
  readonly classWeight?: "balanced" | "none";
}

/**
 * 拟合标定系数。
 *
 * 用带 L2 的批量梯度下降跑逻辑回归。样本量通常只有几十到几百（标注语料贵），
 * 这个规模下 L2 是必需的：`logprobStd` 在同文体对比里可能**完全线性可分**，
 * 无正则的极大似然会把它的权重推向无穷，得到一个在标定集上完美、
 * 在新样本上过度自信的模型。
 */
export function fitCalibration(
  samples: ReadonlyArray<LabeledSample>,
  options: FitOptions,
): PerplexityCalibration {
  if (samples.length < 8) {
    throw new Error(`标定样本太少（${samples.length}）：至少要 8 条，正负都要有。`);
  }
  const featuresPer = samples.map((s) => computePerplexityFeatures(s.scores));
  const vectors: Vectorized[] = samples.map((s, i) => {
    const { x, missing } = featureVector(featuresPer[i]!);
    return { x, y: s.isAi ? 1 : 0, missing };
  });
  if (!vectors.some((v) => v.y === 1) || !vectors.some((v) => v.y === 0)) {
    throw new Error("标定集里必须同时有 AI 样本和人写样本。");
  }

  const dim = CALIBRATION_FEATURES.length;
  // 标准化统计量只用「该特征没缺失」的样本算。
  const featureMean = {} as Record<CalibrationFeature, number>;
  const featureStd = {} as Record<CalibrationFeature, number>;
  CALIBRATION_FEATURES.forEach((key, i) => {
    const col = vectors.filter((v) => !v.missing.has(i)).map((v) => v.x[i]!);
    featureMean[key] = meanOf(col);
    featureStd[key] = stdOf(col);
  });

  const z = vectors.map((v) => v.x.map((raw, i) => {
    if (v.missing.has(i)) return 0; // 缺失 → 标准化后取均值，等于不贡献
    const key = CALIBRATION_FEATURES[i]!;
    return (raw - featureMean[key]) / featureStd[key];
  }));

  const epochs = options.epochs ?? 4000;
  const lr = options.learningRate ?? 0.05;
  const l2 = options.l2 ?? 0.5;
  const n = vectors.length;
  const nPos = vectors.filter((v) => v.y === 1).length;
  const nNeg = n - nPos;
  // balanced：每类总权重相等，与 sklearn 的 class_weight="balanced" 同口径。
  const balanced = (options.classWeight ?? "balanced") === "balanced";
  const wPos = balanced ? n / (2 * nPos) : 1;
  const wNeg = balanced ? n / (2 * nNeg) : 1;
  const sampleWeight = vectors.map((v) => (v.y === 1 ? wPos : wNeg));
  const weightSum = sampleWeight.reduce((a, b2) => a + b2, 0);

  const w = new Array<number>(dim).fill(0);
  let b = 0;
  for (let e = 0; e < epochs; e += 1) {
    const gw = new Array<number>(dim).fill(0);
    let gb = 0;
    for (let s = 0; s < n; s += 1) {
      let logit = b;
      for (let i = 0; i < dim; i += 1) logit += w[i]! * z[s]![i]!;
      const p = 1 / (1 + Math.exp(-logit));
      const err = (p - vectors[s]!.y) * sampleWeight[s]!;
      gb += err;
      for (let i = 0; i < dim; i += 1) gw[i]! += err * z[s]![i]!;
    }
    b -= lr * (gb / weightSum);
    for (let i = 0; i < dim; i += 1) w[i]! -= lr * (gw[i]! / weightSum + l2 * w[i]!);
  }

  const weights = {} as Record<CalibrationFeature, number>;
  CALIBRATION_FEATURES.forEach((key, i) => { weights[key] = w[i]!; });

  // 自评：训练集上的准确率与 AUC。样本少时这数会偏乐观，如实写进 provenance。
  const probs = z.map((row) => {
    let logit = b;
    for (let i = 0; i < dim; i += 1) logit += w[i]! * row[i]!;
    return 1 / (1 + Math.exp(-logit));
  });
  const correct = probs.filter((p, i) => (p >= 0.5 ? 1 : 0) === vectors[i]!.y).length;
  const auc = rocAuc(
    probs.filter((_, i) => vectors[i]!.y === 1),
    probs.filter((_, i) => vectors[i]!.y === 0),
  );

  const humanCorpus = [...new Set(samples.filter((s) => !s.isAi).map((s) => s.corpus))];
  const aiCorpus = [...new Set(samples.filter((s) => s.isAi).map((s) => s.corpus))];
  return {
    modelId: options.modelId,
    featureMean,
    featureStd,
    intercept: b,
    weights,
    provenance: {
      humanSamples: vectors.filter((v) => v.y === 0).length,
      aiSamples: vectors.filter((v) => v.y === 1).length,
      humanCorpus,
      aiCorpus,
      researchOnly: true,
      trainAccuracy: correct / n,
      trainAuc: auc,
      accuracy: correct / n,
      auc,
      fittedAt: new Date().toISOString(),
    },
  };
}

/** 单特征可分性报告 —— 标定前先看哪些特征真的有信号。 */
export function featureSeparability(
  samples: ReadonlyArray<LabeledSample>,
): ReadonlyArray<{ feature: CalibrationFeature; auc: number; available: number }> {
  const feats = samples.map((s) => computePerplexityFeatures(s.scores));
  return CALIBRATION_FEATURES.map((key) => {
    const pairs = feats.map((f, i) => ({ v: f[key], ai: samples[i]!.isAi }))
      .filter((p): p is { v: number; ai: boolean } => typeof p.v === "number" && Number.isFinite(p.v));
    const raw = rocAuc(
      pairs.filter((p) => p.ai).map((p) => p.v),
      pairs.filter((p) => !p.ai).map((p) => p.v),
    );
    // 方向不重要，可分性看偏离 0.5 的程度。
    return { feature: key, auc: Math.max(raw, 1 - raw), available: pairs.length };
  });
}
