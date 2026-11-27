/** Experimental fusion of heterogeneous signals. Weighted logit averaging does not
 * increase two equal values and has not been calibrated as an authorship probability. */

export type AigcBand = "human" | "suspect" | "ai";

export interface AigcBandSpec {
  readonly band: AigcBand;
  readonly label: string;
  /** 含下界。 */
  readonly min: number;
  /** 不含上界（最后一档含 1）。 */
  readonly max: number;
  readonly meaning: string;
}

/** 三档刻度，仅用于风险分展示，不代表第三方检测刻度。 */
export const AIGC_BANDS: ReadonlyArray<AigcBandSpec> = [
  { band: "human", label: "人工特征", min: 0, max: 0.5, meaning: "当前信号偏向人工特征，不能据此证明由人类创作。" },
  { band: "suspect", label: "疑似 AI", min: 0.5, max: 0.99, meaning: "当前信号出现 AI 风格特征，需要结合来源与上下文复核。" },
  { band: "ai", label: "AI 特征", min: 0.99, max: 1, meaning: "当前风险分较高；未经独立标定，不能据此确定生成来源。" },
];

export function bandOf(aigcValue: number): AigcBandSpec {
  const v = Math.max(0, Math.min(1, aigcValue));
  return AIGC_BANDS.find((b) => v >= b.min && (v < b.max || (b.max === 1 && v <= 1))) ?? AIGC_BANDS[0]!;
}

export type AigcSignalId = "perplexity" | "judge" | "surface";

export type AigcSignalStatus =
  /** 拿到了可用的概率。 */
  | "ok"
  /** 有特征但没有标定，给不出概率（只有困惑度层会这样）。 */
  | "uncalibrated"
  /** 没配置 / 被请求方关掉。 */
  | "skipped"
  /** 配了但这次没跑通（后端不可达、模型返回格式错）。 */
  | "failed";

export interface AigcSignal {
  readonly id: AigcSignalId;
  readonly label: string;
  /** 0–1，越高越像 AI；不可用时 null。 */
  readonly value: number | null;
  /** 名义权重（融合时在到场信号里重新归一）。 */
  readonly weight: number;
  readonly status: AigcSignalStatus;
  /** 为什么不可用 / 这一路的备注（给用户看的一句话）。 */
  readonly note: string | null;
  /**
   * 本次结论里的**实际**权重 0–1（满分 1 = 100 分）：缺席/无效/单向证据不足的路为 0，
   * 到场信号按名义权重占比归一。由 fuseAigc 回填；makeSignal 阶段没有这个字段。
   */
  readonly effectiveWeight?: number;
}

export interface AigcVerdict {
  /** 实验融合风险分 0–1，不是已标定概率；模型侧信号全部缺席时 null。 */
  readonly aigcValue: number | null;
  readonly band: AigcBand | null;
  readonly bandLabel: string | null;
  readonly bandMeaning: string | null;
  /** 结论可信度：当前融合未经独立标定，统一 low。 */
  readonly confidence: "low" | "medium" | "high";
  readonly signals: ReadonlyArray<AigcSignal>;
  readonly warnings: ReadonlyArray<string>;
  /** 三档刻度说明，前端画刻度条用，也让 API 用户不用另查文档。 */
  readonly scale: ReadonlyArray<AigcBandSpec>;
}

export const SIGNAL_WEIGHTS: Readonly<Record<AigcSignalId, number>> = {
  perplexity: 0.5,
  judge: 0.35,
  surface: 0.15,
};

export const SIGNAL_LABELS: Readonly<Record<AigcSignalId, string>> = {
  perplexity: "困惑度",
  judge: "AI 特征审校师",
  surface: "规则 + 文体统计",
};

/** 表层信号低于这个值视为「无信息」，不参与融合（见 fuseAigc 内注释）。 */
export const SURFACE_FLOOR = 0.5;

/** 概率进 logit 前的夹逼：0 / 1 的 logit 是无穷，且没有哪路信号有资格说「绝对」。 */
const P_FLOOR = 0.001;
const P_CEIL = 0.999;

function logit(p: number): number {
  const c = Math.max(P_FLOOR, Math.min(P_CEIL, p));
  return Math.log(c / (1 - c));
}

function sigmoid(z: number): number {
  return 1 / (1 + Math.exp(-z));
}

export function makeSignal(
  id: AigcSignalId,
  value: number | null,
  status: AigcSignalStatus,
  note: string | null = null,
): AigcSignal {
  return {
    id,
    label: SIGNAL_LABELS[id],
    value: value === null ? null : Math.round(Math.max(0, Math.min(1, value)) * 1000) / 1000,
    weight: SIGNAL_WEIGHTS[id],
    status,
    note,
  };
}

/**
 * 融合。输入三路信号（缺哪路就给 value=null），输出 AIGC 值 + 档位 + 可信度。
 *
 * 纯函数，方便单测覆盖各种缺席组合。
 */
export function fuseAigc(input: ReadonlyArray<AigcSignal>): AigcVerdict {
  /*
   * 表层信号是**单向**证据：规则命中密、文体指标越界（aiRisk 高）确实说明像 AI；
   * 但反过来不成立——实测被朱雀判 0.996 的章节在规则层是 0 条命中、人味分 72。
   * 所以低于 SURFACE_FLOOR 的表层值不携带信息，不能让它把两路模型信号的强结论
   * 拉出 AI 特征档；只在偏高时参与融合，往上推。
   */
  const signals = input.map((s) => (
    s.id === "surface" && s.status === "ok" && typeof s.value === "number" && s.value < SURFACE_FLOOR
      ? { ...s, note: [s.note, "表层未见明显异常，不参与融合（AI 正文常在表层零命中，低值不携带信息）。"].filter(Boolean).join(" ") }
      : s
  ));
  const live = signals.filter((s) => s.status === "ok" && typeof s.value === "number"
    && !(s.id === "surface" && (s.value as number) < SURFACE_FLOOR));
  const modelSide = live.filter((s) => s.id !== "surface");
  const warnings: string[] = [];

  for (const s of signals) {
    if (s.status !== "ok" && s.note) warnings.push(`${s.label}：${s.note}`);
  }

  if (modelSide.length === 0) {
    warnings.push(
      "只有规则 + 文体统计一路信号，判不了精心生成的正文，不给 AIGC 值。"
      + "特征仅供辅助复核，不代表已验证的生成来源。",
    );
    return {
      aigcValue: null, band: null, bandLabel: null, bandMeaning: null,
      confidence: "low",
      signals: signals.map((s) => ({ ...s, effectiveWeight: 0 })),
      warnings, scale: AIGC_BANDS,
    };
  }

  const weightSum = live.reduce((acc, s) => acc + s.weight, 0);
  const z = live.reduce((acc, s) => acc + (s.weight / weightSum) * logit(s.value as number), 0);
  const aigcValue = Math.round(sigmoid(z) * 1000) / 1000;
  const spec = bandOf(aigcValue);
  const effective = new Map(live.map((s) => [s.id, s.weight / weightSum]));
  const weighed = signals.map((s) => ({ ...s, effectiveWeight: effective.get(s.id) ?? 0 }));

  const confidence: AigcVerdict["confidence"] = "low";
  if (modelSide.length >= 2 && Math.max(...modelSide.map(s => s.value!)) - Math.min(...modelSide.map(s => s.value!)) > 0.25) {
    warnings.push("模型信号分歧较大，需要人工复核。");
  }
  warnings.push("实验风险分：融合权重尚未通过独立小说数据标定；分数不是 AI 生成概率，也不是 AI 字数占比。");
  for (const signal of modelSide) {
    if (signal.note) warnings.push(`${signal.label}：${signal.note}`);
  }

  return {
    aigcValue,
    band: spec.band,
    bandLabel: spec.label,
    bandMeaning: spec.meaning,
    confidence,
    signals: weighed,
    warnings,
    scale: AIGC_BANDS,
  };
}
