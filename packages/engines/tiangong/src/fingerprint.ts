/**
 * AI 文学腔指纹 —— 对「写得好的 AI 正文」做确定性统计。
 *
 * 为什么规则层和审校师都抓不住它：
 *
 * 《都市怪谈》第 1 章被朱雀判 AIGC 0.996，困惑度层给 0.898，但规则层 0 命中、
 * DeepSeek 审校师给 0.18 还把「短句独立成段」当成人味证据。那一章没有任何
 * 模板句，它露馅的方式是**文学腔的密度**：
 *
 *   | 特征 | 该章实测 | 人类小说 |
 *   |---|---|---|
 *   | 明喻（像/像是/仿佛/如同/宛如） | 18 处 / 2282 字 ≈ 7.9/千字 | 见 FINGERPRINT_BAND |
 *   | 惊讶标记（忽然/猛地/猛然/竟/不禁） | 7 处 ≈ 3.1/千字 | 见 FINGERPRINT_BAND |
 *   | 破折号「——」 | 5 处 | 见 FINGERPRINT_BAND |
 *   | 一行短段（≤12 字独立成段） | 10 段 / 49 段 = 20% | 见 FINGERPRINT_BAND |
 *   | 段末收束成明喻（「……，像是有什么东西在吹。」） | 高 | 低 |
 *   | 含混套语（有什么东西 / 说不清的 / 若有若无 / 某种） | 密 | 稀 |
 *
 * 这些都是**可数的**，而 LLM 数不准——所以由本模块确定性地算出来，再把数字
 * 喂给审校师当客观依据（judge.ts），同时作为写书侧的成稿门禁（creation-cycle）。
 *
 * ## 这里的阈值和「写书规范」的红线不是一个东西，别去对齐
 *
 * FINGERPRINT_BAND 的 high 是**检测判据**：取人类小说分布的上界，超出才算偏离——
 * 它回答「这篇是否落在人类写法之外」。写书侧的可数红线（见
 * `creation-loop/skills/小说正文-Skill.md` 的「去AI味写作规范」）是**写作目标**，
 * 刻意订得更严，让成稿落在人类区间里侧而不是压线。两个数字天然不同，
 * 谁也不该照着谁改；写作红线的当前值以那份 Skill 为准，这里不复述。
 *
 * ## 边界
 *
 * 指纹是**文学腔 AI**的形状，不是所有 AI 的形状；也不是所有人类都不写明喻。
 * 所以它和 stylometry 一样，给的是「这篇在人类小说分布的什么位置」，参照带见
 * {@link FINGERPRINT_BAND}，由 `scripts/fingerprint-corpus.mts` 在人类语料上统计。
 */

export interface FingerprintMetric {
  readonly id: string;
  readonly label: string;
  /** 每千字密度（或比例），见各项说明。 */
  readonly value: number;
  /** 人类小说 p95（只有上界：这些量只在偏高时才是 AI 证据）。 */
  readonly humanHigh: number;
  /** 越界幅度：0 = 未越界；0.5 = 超出上界 50%。 */
  readonly excess: number;
  readonly meaning: string;
  readonly suggestion: string;
  /** 命中的原文片段（前端高亮、审校师引用用）。最多 8 条。 */
  readonly samples: ReadonlyArray<string>;
}

export interface FingerprintResult {
  readonly metrics: ReadonlyArray<FingerprintMetric>;
  /** 越界项数。 */
  readonly outOfBand: number;
  /** 强指纹（{@link STRONG_FINGERPRINTS}）里越界的项数——门禁只看这个。 */
  readonly strongOutOfBand: number;
  /** 文本太短时 false。 */
  readonly measurable: boolean;
  /** 统计基数（字符数，去掉全角空格与标题）。 */
  readonly chars: number;
}

interface BandSpec {
  readonly id: string;
  readonly label: string;
  readonly high: number;
  readonly meaning: string;
  readonly suggestion: string;
}

/**
 * 人类小说参照上界（p95）。
 *
 * 统计自 `.skoob/tianwang/sources` 三部已出版人写小说（《无限恐怖》《狗在初生魔门》
 * 《红楼梦》），2300 字切块 n=2973；对照本项目生成的 623 章 AI 正文。
 * 2026-09-03 实测（`scripts/fingerprint-corpus.mts`）：
 *
 *   | 指标 | 人类 p50 / p95 | AI p50 | 单指标 AUC |
 *   |---|---|---|---|
 *   | 明喻密度 | 0.90 / 2.86 | 6.99 | **0.986** |
 *   | 破折号密度 | 0.00 / 0.96 | 4.66 | **0.998** |
 *   | 段末明喻收束 | 0.03 / 0.14 | 0.16 | **0.930** |
 *   | 含混套语密度 | 0.00 / 0.49 | 1.02 | 0.878 |
 *   | 感官公式 | 0.00 / 0.48 | 0.40 | 0.717 |
 *   | 惊讶标记密度 | 0.48 / 2.41 | 0.95 | 0.594（人类网文也爱用「忽然」，弱） |
 *   | 一行短段占比 | 0.20 / 0.39 | 0.19 | 0.522（人类网文短段更多，**不是** AI 证据） |
 *
 * 前四项是**强指纹**（{@link STRONG_FINGERPRINTS}），后三项只作提示。
 * 以「强指纹 ≥2 项越界」为门槛：人类误伤 2.3%，AI 命中 96.1%（AUC 0.995）；
 * ≥3 项：误伤 0.1%，命中 79.9%。
 * 改数字前先重跑脚本，不要凭感觉调。
 */
export const FINGERPRINT_BAND: ReadonlyArray<BandSpec> = [
  {
    id: "simile-density",
    label: "明喻密度",
    high: 3.0,
    meaning: "每千字「像 / 像是 / 仿佛 / 如同 / 宛如 / 好似」的次数。文学腔 AI 每段都要打一个比方。",
    suggestion: "每个场景最多留 1 处真正点亮画面的明喻，其余换成精确动词或直接写感官。",
  },
  {
    id: "surprise-density",
    label: "惊讶标记密度",
    high: 2.5,
    meaning: "每千字「忽然 / 猛地 / 猛然 / 竟 / 竟然 / 不禁 / 蓦地」的次数。AI 靠它制造突然感。",
    suggestion: "删掉标记词，用动作本身的速度传递突然：「他转头」比「他猛地转头」更快。",
  },
  {
    id: "dash-density",
    label: "破折号密度",
    high: 1.0,
    meaning: "每千字「——」的次数。AI 用它做停顿后揭晓。",
    suggestion: "改逗号或句号，直接写完整句。",
  },
  {
    id: "one-liner-ratio",
    label: "一行短段占比",
    high: 0.4,
    meaning: "≤12 字独立成段的段落占全部非对白段落的比例。悬念腔 AI 爱「方雨晴。」「他没答。」这种电报体。",
    suggestion: "把短段并回前后叙事段；一章最多 5 个短段，且不能连排。",
  },
  {
    id: "para-ending-simile",
    label: "段末明喻收束",
    high: 0.15,
    meaning: "以明喻结尾的段落占比。「……，像是有什么东西在吹。」是 AI 段落收束的默认句式。",
    suggestion: "段末改用动作或具体物件定格，不要每段都用比方收尾。",
  },
  {
    id: "vague-formula",
    label: "含混套语密度",
    high: 0.5,
    meaning: "每千字「有什么东西 / 说不清的 / 若有若无 / 某种 / 难以言喻 / 莫名」的次数。用含混代替具体，是 AI 制造氛围的省事写法。",
    suggestion: "写清楚是什么：气味是什么味，声音像什么东西发出来的，或者干脆删掉那句。",
  },
  {
    id: "sensory-formula",
    label: "感官公式",
    high: 0.5,
    meaning: "每千字「一股 / 一丝 / 一线 / 一阵」+ 感官名词（气味 / 凉意 / 光 / 剧痛 …）的次数。每个场景标配一嗅一听一触，是模板化的五感。",
    suggestion: "五感细节要服务情节，不是每场景配额；删掉不推动任何东西的那几处。",
  },
];

/** 判别力 AUC ≥ 0.85 的四项：写书门禁与审校师只把这四项当硬证据。 */
export const STRONG_FINGERPRINTS: ReadonlySet<string> = new Set([
  "simile-density", "dash-density", "para-ending-simile", "vague-formula",
]);

const SIMILE = /像是|仿佛|如同|宛如|好似|(?<![好想不])像(?![素样片])/gu;
const SURPRISE = /忽然|猛地|猛然|竟然|(?<![究毕])竟(?![争])|不禁|蓦地/gu;
const DASH = /——/gu;
const VAGUE = /有什么东西|说不清的|若有若无|某种|难以言喻|莫名/gu;
const SENSORY = /一(?:股|丝|线|阵)(?:[^，。！？；、\n]{0,4})(?:气|味|凉|光|痛|寒|暖|热|香|风|声|甜|腥|潮|意)/gu;

function collect(text: string, re: RegExp, max = 8): { count: number; samples: string[] } {
  const samples: string[] = [];
  let count = 0;
  for (const m of text.matchAll(re)) {
    count += 1;
    if (samples.length < max && m.index !== undefined) {
      const start = Math.max(0, m.index - 10);
      const end = Math.min(text.length, m.index + m[0].length + 10);
      samples.push(text.slice(start, end).replace(/\n/gu, " "));
    }
  }
  return { count, samples };
}

function isDialogue(p: string): boolean {
  return /^[“「"]/u.test(p.trim());
}

export function analyzeFingerprint(content: string): FingerprintResult {
  // 去标题、去全角缩进；标题行不算段落。
  const text = content
    .replace(/^#{1,6}\s.*$/gmu, "")
    .replace(/　/gu, "")
    .trim();
  const paragraphs = text.split(/\n+/u).map((p) => p.trim()).filter(Boolean);
  const chars = text.replace(/\s/gu, "").length;
  if (chars < 300 || paragraphs.length < 5) {
    return { metrics: [], outOfBand: 0, strongOutOfBand: 0, measurable: false, chars };
  }
  const perK = chars / 1000;

  const simile = collect(text, SIMILE);
  const surprise = collect(text, SURPRISE);
  const dash = collect(text, DASH);
  const vague = collect(text, VAGUE);
  const sensory = collect(text, SENSORY);

  const narrative = paragraphs.filter((p) => !isDialogue(p));
  const oneLiners = narrative.filter((p) => p.replace(/[。！？…”"]/gu, "").length <= 12);
  const endingSimile = paragraphs.filter((p) => {
    // 取段落最后一句，看句中有没有明喻。
    const sentences = p.split(/(?<=[。！？…])/u).map((s) => s.trim()).filter(Boolean);
    const last = sentences[sentences.length - 1] ?? "";
    return new RegExp(SIMILE.source, "u").test(last);
  });

  const raw: Record<string, { value: number; samples: string[] }> = {
    "simile-density": { value: simile.count / perK, samples: simile.samples },
    "surprise-density": { value: surprise.count / perK, samples: surprise.samples },
    "dash-density": { value: dash.count / perK, samples: dash.samples },
    "one-liner-ratio": {
      value: narrative.length > 0 ? oneLiners.length / narrative.length : 0,
      samples: oneLiners.slice(0, 8),
    },
    "para-ending-simile": {
      value: paragraphs.length > 0 ? endingSimile.length / paragraphs.length : 0,
      samples: endingSimile.slice(0, 8).map((p) => p.slice(-24)),
    },
    "vague-formula": { value: vague.count / perK, samples: vague.samples },
    "sensory-formula": { value: sensory.count / perK, samples: sensory.samples },
  };

  const metrics = FINGERPRINT_BAND.map((band): FingerprintMetric => {
    const r = raw[band.id] ?? { value: 0, samples: [] };
    const excess = r.value > band.high && band.high > 0 ? (r.value - band.high) / band.high : 0;
    return {
      id: band.id,
      label: band.label,
      value: Math.round(r.value * 100) / 100,
      humanHigh: band.high,
      excess: Math.round(excess * 100) / 100,
      meaning: band.meaning,
      suggestion: band.suggestion,
      samples: r.samples,
    };
  });

  return {
    metrics,
    outOfBand: metrics.filter((m) => m.excess > 0).length,
    strongOutOfBand: metrics.filter((m) => m.excess > 0 && STRONG_FINGERPRINTS.has(m.id)).length,
    measurable: true,
    chars,
  };
}

/**
 * 强指纹越界项数 → AI 概率。
 *
 * 数字直接来自语料实测的误伤率（见 FINGERPRINT_BAND 注释）：
 *   0 项：人类占绝大多数，但 AI 也有 4% 落在这里 → 0.15（无信息，融合时会被 SURFACE_FLOOR 挡掉）
 *   1 项：人类 11.4% 会中一项，AI 几乎全中 → 0.45（仍不参与融合）
 *   2 项：人类误伤 2.3% → 0.80
 *   3 项：误伤 0.1% → 0.92
 *   4 项：全中 → 0.96
 * 弱指纹越界每项再加 0.02，只做微调。
 */
export function fingerprintAiProbability(result: FingerprintResult): number | null {
  if (!result.measurable) return null;
  const strong = [0.15, 0.45, 0.8, 0.92, 0.96][Math.min(4, result.strongOutOfBand)]!;
  const weak = Math.max(0, result.outOfBand - result.strongOutOfBand) * 0.02;
  return Math.min(0.98, strong + weak);
}

/**
 * 给审校师 / 修订师看的一段客观统计（纯文本）。LLM 数不准，这里替它数好。
 */
export function formatFingerprintReport(result: FingerprintResult): string {
  if (!result.measurable) return "（文本太短，指纹统计不可用）";
  const lines = result.metrics.map((m) => {
    const strong = STRONG_FINGERPRINTS.has(m.id) ? "【强指纹】" : "";
    const flag = m.excess > 0 ? `⚠ 超人类上界 ${Math.round(m.excess * 100)}%` : "正常";
    const sample = m.samples.length > 0 && m.excess > 0 ? `　例：${m.samples.slice(0, 3).map((s) => `「${s}」`).join(" ")}` : "";
    return `- ${strong}${m.label}：${m.value}（人类小说 p95 ≤ ${m.humanHigh}）${flag}${sample}`;
  });
  return `全文 ${result.chars} 字，${result.outOfBand} 项超出人类小说区间（其中强指纹 ${result.strongOutOfBand} 项）：\n${lines.join("\n")}`;
}
