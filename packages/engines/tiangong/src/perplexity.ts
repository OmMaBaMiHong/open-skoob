/** Frozen-model prompt likelihood features. These are statistical signals, not proof of authorship.
 * Any change to tokenization, windows or segmentation requires fresh held-out calibration. */
/**
 * 一个 token 的打分结果（teacher forcing：给定前缀，模型对**实际出现的**
 * 那个 token 给出的对数概率）。
 */
export interface TokenScore {
  readonly token: string;
  /** `ln P(token | prefix)`，恒 ≤ 0。 */
  readonly logprob: number;
  /**
   * 实际 token 在该位置的概率排名（1 = 模型的首选）。
   * 后端没返回 top_logprobs 时为 null —— 排名类特征随之不可用。
   */
  readonly rank: number | null;
}

/** 分窗统计的窗口大小（token）。太小噪声大，太大抹平起伏。 */
export const PERPLEXITY_WINDOW = 32;

export interface PerplexityFeatures {
  readonly tokenCount: number;
  /** 困惑度 `exp(-mean(logprob))`。越低越可预测 → 越像 AI。 */
  readonly perplexity: number;
  /** 平均对数概率（= `-ln(perplexity)`）。 */
  readonly meanLogprob: number;
  /** 逐 token logprob 的标准差 —— burstiness 的核心量，越低越像 AI。 */
  readonly logprobStd: number;
  /** 分窗困惑度的标准差：人类各段起伏大，AI 全程平稳。 */
  readonly windowPerplexityStd: number;
  /** 最「惊讶」的那个窗口的困惑度：人类文本总有几处高困惑窗口。 */
  readonly maxWindowPerplexity: number;
  /** 实际 token 命中模型首选的比例；无 rank 时 null。 */
  readonly top1Rate: number | null;
  /** 实际 token 落在 top-10 的比例；无 rank 时 null。 */
  readonly topKRate: number | null;
  /** 平均 `ln(rank)` —— rank 是重尾分布，取对数再平均；无 rank 时 null。 */
  readonly meanLogRank: number | null;
}

function mean(v: ReadonlyArray<number>): number {
  return v.length === 0 ? 0 : v.reduce((a, b) => a + b, 0) / v.length;
}

function std(v: ReadonlyArray<number>): number {
  if (v.length < 2) return 0;
  const m = mean(v);
  return Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / v.length);
}

/** 困惑度会被极端值撑爆（一个 logprob=-20 的 token 就能把 PPL 顶到天上）—— 统一封顶。 */
const MAX_PERPLEXITY = 1e4;

function perplexityOf(logprobs: ReadonlyArray<number>): number {
  if (logprobs.length === 0) return 1;
  return Math.min(MAX_PERPLEXITY, Math.exp(-mean(logprobs)));
}

/** token 序列 → 特征。纯函数，不依赖任何后端。 */
export function computePerplexityFeatures(
  scores: ReadonlyArray<TokenScore>,
): PerplexityFeatures {
  // 第一个 token 没有前缀，其 logprob 无意义（多数后端回 null，这里统一剔除）。
  const usable = scores.filter((s) => Number.isFinite(s.logprob));
  const logprobs = usable.map((s) => s.logprob);
  if (logprobs.length === 0) {
    return {
      tokenCount: 0, perplexity: 1, meanLogprob: 0, logprobStd: 0,
      windowPerplexityStd: 0, maxWindowPerplexity: 1,
      top1Rate: null, topKRate: null, meanLogRank: null,
    };
  }

  // 分窗：不足一个窗口时退化成整段一个窗口。
  const windows: number[] = [];
  for (let i = 0; i < logprobs.length; i += PERPLEXITY_WINDOW) {
    windows.push(perplexityOf(logprobs.slice(i, i + PERPLEXITY_WINDOW)));
  }
  if (windows.length === 0) windows.push(perplexityOf(logprobs));

  const ranks = usable.map((s) => s.rank).filter((r): r is number => typeof r === "number" && r >= 1);
  // rank 完全拿不到（后端没给 top_logprobs）时，排名类特征整体不可用。
  const hasRanks = ranks.length > 0;

  /*
   * ⚠️ rank === null 不是「不知道」，是「排在 top-k 之外」——适配器只在
   * 实际 token 落在候选表外时才置 null。所以：
   *   - top1Rate / topKRate 的**分母必须是全部 token**。只拿有 rank 的位置
   *     当分母，等于把所有低概率 token 悄悄扔掉，比例会被系统性抬高
   *     （AI 与人类的差异恰恰就藏在那些低概率 token 里，抹掉就没得比了）。
   *   - meanLogRank 不行：null 位置的真实排名可能是几十也可能是几万，
   *     没法参与求均值，只能在有 rank 的位置上算，并要求覆盖率够。
   */
  const rankCoverage = ranks.length / usable.length;
  const topKIsMeaningful = ranks.every((r) => r <= 10) ? ranks.length > 0 : true;

  return {
    tokenCount: usable.length,
    perplexity: perplexityOf(logprobs),
    meanLogprob: mean(logprobs),
    logprobStd: std(logprobs),
    windowPerplexityStd: std(windows),
    maxWindowPerplexity: Math.max(...windows),
    top1Rate: hasRanks ? ranks.filter((r) => r === 1).length / usable.length : null,
    topKRate: hasRanks && topKIsMeaningful
      ? ranks.filter((r) => r <= 10).length / usable.length
      : null,
    // 覆盖率低于一半时，剩下的样本已经被「只保留高概率 token」严重选择偏倚，
    // 均值没有代表性 —— 不给数。
    meanLogRank: hasRanks && rankCoverage >= 0.5 ? mean(ranks.map((r) => Math.log(r))) : null,
  };
}

/* ══════════════════════════════════════════════════════════════════
   标定
   ══════════════════════════════════════════════════════════════════ */

/** 参与打分的特征名。改动它必须重新标定。 */
export const CALIBRATION_FEATURES = [
  "meanLogprob",
  "logprobStd",
  "windowPerplexityStd",
  "top1Rate",
  "meanLogRank",
] as const;

export type CalibrationFeature = (typeof CALIBRATION_FEATURES)[number];

/**
 * 标定系数 —— 一条在标注语料上拟合出来的逻辑回归。
 *
 * ⚠️ **困惑度是模型相关的**：换打分模型，同一段文本的 PPL 会整体平移。
 * 所以每个打分模型必须有自己的一套系数，`modelId` 就是这个绑定关系。
 * 拿 A 模型的系数去读 B 模型的困惑度，结论没有意义。
 *
 * 标定流程见 `scripts/calibrate-perplexity.ts`：跑正负语料 → 标准化 → 拟合 →
 * 输出这个结构。
 */
export interface PerplexityCalibration {
  /** 打分模型标识；与产生这批系数的模型必须一致。 */
  readonly modelId: string;
  readonly scoring?: {
    readonly modelRevision: string;
    readonly featureVersion: string;
    readonly contextWindow: number;
    readonly stride: number;
    readonly segmentationVersion: string;
  };
  /** 特征标准化用的均值 / 标准差（拟合语料上的统计量）。 */
  readonly featureMean: Readonly<Record<CalibrationFeature, number>>;
  readonly featureStd: Readonly<Record<CalibrationFeature, number>>;
  readonly intercept: number;
  readonly weights: Readonly<Record<CalibrationFeature, number>>;
  /** 标定语料与效果，写进产物便于追溯——没有这段就不知道分数可信到什么程度。 */
  readonly provenance: {
    readonly humanSamples: number;
    readonly aiSamples: number;
    readonly humanCorpus: ReadonlyArray<string>;
    readonly aiCorpus: ReadonlyArray<string>;
    /** 独立评估依据；训练集指标不得充当独立评估。 */
    readonly validation?: { readonly heldOut: boolean; readonly humanDocuments: number; readonly aiDocuments: number; readonly releasePassed: boolean };
    /** 历史字段：拟合训练集的准确率 / AUC，不是上线准确率。 */
    readonly trainAccuracy?: number;
    readonly trainAuc?: number;
    readonly researchOnly?: boolean;
    readonly accuracy: number;
    readonly auc: number;
    readonly fittedAt: string;
  };
}

export interface PerplexityVerdict {
  readonly features: PerplexityFeatures;
  /**
   * AI 生成概率 0-1，**与朱雀同向**（越高越像 AI）。
   * 没有标定系数时为 null —— 宁可不给数，也不给一个瞎编的概率。
   */
  readonly aiProbability: number | null;
  /** 用的哪套标定；null = 未标定。 */
  readonly calibrationModelId: string | null;
  /** 打分模型与标定模型不一致时为 true —— 此时 aiProbability 不可信。 */
  readonly calibrationMismatch: boolean;
  /** token 数太少，统计量不稳，结论仅供参考。 */
  readonly lowConfidence: boolean;
  /**
   * 标定本身单薄（任一类样本 < {@link MIN_CALIBRATION_SAMPLES_PER_CLASS}）时的告警。
   * 对外卖 API 必须把这个透出去：概率值再好看，标定集只有几条就不能当准绳。
   */
  readonly calibrationWarning: string | null;
}

/** token 数低于这个量，困惑度统计噪声太大，不给结论。 */
export const MIN_TOKENS_FOR_VERDICT = 96;

/** 每类标定样本低于这个数，标定视为单薄，输出带告警。 */
export const MIN_CALIBRATION_SAMPLES_PER_CLASS = 30;

function featureValue(f: PerplexityFeatures, key: CalibrationFeature): number | null {
  const v = f[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * 特征 → AI 概率。
 *
 * 缺少标定系数（或打分模型与标定模型对不上）时**返回 null**，不返回一个
 * 拍脑袋的数。这个模块是要拿去卖 API 的，给不出可信数值时必须说给不出。
 */
export function scorePerplexity(
  features: PerplexityFeatures,
  calibration: PerplexityCalibration | null,
  scorerModelId?: string,
  scoring?: PerplexityCalibration["scoring"] | null,
): PerplexityVerdict {
  const short = features.tokenCount < MIN_TOKENS_FOR_VERDICT;
  const validated = calibration?.provenance.validation;
  const independentlyValidated = validated?.heldOut === true && validated.releasePassed === true
    && validated.humanDocuments >= 2000 && validated.aiDocuments >= 2000;
  const lowConfidence = short || !independentlyValidated;
  if (!calibration) {
    return {
      features, aiProbability: null, calibrationModelId: null,
      calibrationMismatch: false, lowConfidence,
      calibrationWarning: "没有标定系数，无法给出 AI 概率。先跑 scripts/calibrate-perplexity.ts。",
    };
  }
  const versionMismatch = !scoring || !calibration.scoring
    || (Object.keys(scoring) as Array<keyof NonNullable<typeof scoring>>).some(key => scoring[key] !== calibration.scoring?.[key]);
  const mismatch = (Boolean(scorerModelId) && scorerModelId !== calibration.modelId) || versionMismatch;
  const { humanSamples, aiSamples } = calibration.provenance;
  const thin = Math.min(humanSamples, aiSamples) < MIN_CALIBRATION_SAMPLES_PER_CLASS;
  const calibrationWarning = mismatch
    ? `模型或全文计分版本与标定不一致（${calibration.modelId} / ${scorerModelId}），需要使用当前模型 revision、窗口及分段策略重新标定。`
    : thin
      ? `标定集单薄（人写 ${humanSamples} / AI ${aiSamples}，每类建议 ≥ ${MIN_CALIBRATION_SAMPLES_PER_CLASS}），不输出概率。`
      : !independentlyValidated ? "缺少通过发布门槛的独立评估，当前仅为实验特征，不能输出已标定概率。"
      : short ? "文本 token 太少，统计依据不足。" : null;

  const coefficients = [calibration.intercept, ...CALIBRATION_FEATURES.flatMap(key => [calibration.weights[key], calibration.featureMean[key], calibration.featureStd[key]])];
  if (!coefficients.every(Number.isFinite)) return {
    features, aiProbability: null, calibrationModelId: calibration.modelId, calibrationMismatch: true,
    lowConfidence: true, calibrationWarning: "标定系数缺失或无效，不输出概率。",
  };
  let z = calibration.intercept;
  for (const key of CALIBRATION_FEATURES) {
    const raw = featureValue(features, key);
    // rank 类特征在没有 top_logprobs 的后端上是 null —— 该项直接不参与，
    // 而不是当 0 处理（0 是标准化后的均值，会悄悄把它当"平均水平"）。
    if (raw === null && calibration.weights[key] !== 0) return {
      features, aiProbability: null, calibrationModelId: calibration.modelId, calibrationMismatch: true,
      lowConfidence: true, calibrationWarning: `当前缺少标定所需特征 ${key}，不能省略此项后继续输出概率。`,
    };
    if (raw === null) continue;
    const sd = calibration.featureStd[key];
    const zi = sd > 0 ? (raw - calibration.featureMean[key]) / sd : 0;
    z += calibration.weights[key] * zi;
  }
  return {
    features,
    aiProbability: mismatch || thin || short || !independentlyValidated ? null : 1 / (1 + Math.exp(-z)),
    calibrationModelId: calibration.modelId,
    calibrationMismatch: mismatch,
    lowConfidence: lowConfidence || thin || mismatch,
    calibrationWarning,
  };
}
