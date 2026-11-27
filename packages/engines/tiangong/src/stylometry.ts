/**
 * 文体计量 —— 去 AI 味检测的**统计维度**。
 *
 * 为什么需要它：现有的 56 条规则 + 112 条词汇替换查的是「AI 助手腔」——
 * markdown 标题、编号列表、「首先/其次/最后」、「不禁」「缓缓」这类烂词。
 * 小说正文里这些几乎不会出现，所以一篇被腾讯朱雀判到 AIGC 0.996 的章节，
 * 在我们这儿是 0 条词汇违规、0 条高危、72 分「通过」。两边结论完全相反。
 *
 * 差在哪：朱雀那类检测器算的是**可预测性**（token 似然 / 困惑度 + burstiness），
 * 不是查违禁词。规则引擎复刻不了模型打分，但可预测性会在文本表面留下可测的痕迹：
 *   - 句子长度都差不多（人类写作长短句剧烈起伏）
 *   - 句号密度畸高（把段落剁成一串等长短句）
 *   - 每句的分句数（逗号数）高度一致
 *   - 句首反复用同一个主语开头
 *   - 三元组多样度过高 —— 太干净、没有人类的自然重复
 * 这些是本模块测的东西。**它不是 AIGC 概率，也不冒充**：它给的是
 * 「这篇文本的 7 项文体指标，落在人类小说语料的什么位置」。
 *
 * ## 人类参照带的来源
 *
 * {@link HUMAN_BAND} 的上下界是 p05 / p95，统计自本地 `.skoob/tianwang/sources`
 * 里三部**已出版人写小说**（《无限恐怖》zhttty、《狗在初生魔门》、《红楼梦》），
 * 按 2300 字切块，n = 90 块。三部横跨网文与古典白话，带宽因此偏宽 ——
 * 宁可漏报也不误伤正常人类文风。落在带外才算异常。
 */

export type StyleDeviation = "high" | "low" | null;

export interface StyleMetric {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  /** 人类语料 p05。 */
  readonly humanLow: number;
  /** 人类语料 p95。 */
  readonly humanHigh: number;
  /** 落在带外的方向；null = 正常。 */
  readonly deviation: StyleDeviation;
  /** 越界幅度（0 = 刚好压线，0.42 = 超出边界 42%）。 */
  readonly excess: number;
  /** 这个指标在说什么。 */
  readonly meaning: string;
  /** 越界时怎么改。 */
  readonly suggestion: string;
}

export interface StylometryResult {
  readonly metrics: ReadonlyArray<StyleMetric>;
  /** 落在人类带外的指标数。 */
  readonly outOfBand: number;
  /** 文本太短（不足 8 句）时测不出分布，全部指标不可信。 */
  readonly measurable: boolean;
}

interface BandSpec {
  readonly id: string;
  readonly label: string;
  readonly low: number;
  readonly high: number;
  readonly meaning: string;
  /** 超上界怎么改。 */
  readonly tooHigh: string;
  /** 低于下界怎么改。 */
  readonly tooLow: string;
}

/**
 * 人类小说语料参照带（p05 / p95，n = 90 块，见文件头注释）。
 *
 * ⚠️ 改这些数要重新跑语料统计，不要凭感觉调 —— 带宽一窄就开始误伤人类文风，
 * 这个检测器的价值就没了。
 */
export const HUMAN_BAND: ReadonlyArray<BandSpec> = [
  {
    id: "sentence-length-cv",
    label: "句长起伏",
    low: 0.465, high: 0.954,
    meaning: "句子长度的变异系数。人类写作长短句剧烈交替，AI 倾向写成一样长。",
    tooHigh: "长短句落差过大到不自然，检查是不是有超长句没断开。",
    tooLow: "句子太齐整了。挑几处把两三句并成一个长句，再插一个三五字的短句。",
  },
  {
    id: "paragraph-length-cv",
    label: "段长起伏",
    low: 0.384, high: 0.744,
    meaning: "段落长度的变异系数。人类的段落有长有短，AI 常写成豆腐块。",
    tooHigh: "段落长短过于悬殊，检查是否有超长段。",
    tooLow: "段落像切好的豆腐块。合并几段，再单独留一行短句成段。",
  },
  {
    id: "clause-count-cv",
    label: "分句节奏",
    low: 0.433, high: 0.876,
    meaning: "每句里逗号分句数的变异系数。AI 爱写「A，B，C。」这种固定三拍。",
    tooHigh: "分句数忽多忽少，检查是否有超长排比。",
    tooLow: "每句都是相同拍数的排比。打散几处，让有的句子一气呵成、有的只剩半句。",
  },
  {
    id: "period-density",
    label: "句号密度",
    low: 5.96, high: 26.09,
    meaning: "每千字的句号数。把段落剁成一串等长短句时它会飙高——最容易暴露的 AI 节奏。",
    tooHigh: "短句切得太碎。把相邻的短句用逗号／分号连成长句，只在真正要顿住的地方用句号。",
    tooLow: "长句连绵没有停顿，读起来会喘不过气。",
  },
  {
    id: "mean-sentence-length",
    label: "平均句长",
    low: 24.34, high: 67.26,
    meaning: "平均每句字数。过短说明整篇都在用短促陈述句。",
    tooHigh: "句子普遍过长，读者会累。",
    tooLow: "整篇都是短促陈述句。至少让叙述段落里的句子长起来，把短句留给动作和对白。",
  },
  {
    id: "opening-repeat",
    label: "句首重复",
    low: 0.058, high: 0.242,
    meaning: "最高频的句首二字占全部句子的比例。AI 爱连着用同一个主语起句。",
    tooHigh: "太多句子用同一个词起头（多半是主角名或「他」）。改用动作、环境、对白起句。",
    tooLow: "句首过于分散，通常不是问题。",
  },
  {
    id: "trigram-diversity",
    label: "三字组多样度",
    low: 0.901, high: 0.959,
    meaning: "不重复三字组的占比。人类写作有自然的措辞回环，AI 打磨得过于干净。",
    tooHigh: "文本「过于干净」，没有任何自然的措辞回环——过度打磨的典型特征。",
    tooLow: "重复用词偏多，检查是否有套话。",
  },
];

/** 变异系数（标准差 / 均值）。 */
function cv(values: ReadonlyArray<number>): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  if (mean === 0) return 0;
  const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance) / mean;
}

/** 按中日文句末标点切句（英文按 .!? 切）。 */
function splitSentences(content: string, isEnglish: boolean): string[] {
  const parts = isEnglish
    ? content.split(/(?<=[.!?])\s+/u)
    : content.split(/(?<=[。！？…”])\s*/u);
  return parts.map((s) => s.trim()).filter((s) => s.length > 1);
}

export function analyzeStylometry(
  content: string,
  language: "zh" | "en" = "zh",
): StylometryResult {
  const isEnglish = language === "en";
  // 全角空格是章节缩进，不是内容；算密度时要去掉，否则每千字指标被稀释。
  const text = content.replace(/　/gu, "").trim();
  const sentences = splitSentences(text, isEnglish);
  const paragraphs = text.split(/\n+/u).map((p) => p.trim()).filter(Boolean);

  // 不足 8 句时分布统计没有意义（一段对白就能让 CV 乱跳）。
  if (sentences.length < 8 || text.length < 300) {
    return { metrics: [], outOfBand: 0, measurable: false };
  }

  const sentenceLengths = sentences.map((s) => s.length);
  const paragraphLengths = paragraphs.map((p) => p.length);
  const clauseCounts = sentences.map(
    (s) => (s.match(isEnglish ? /,/gu : /[，、]/gu) ?? []).length + 1,
  );

  // 句首二字（先剥掉引号——对白起句的引号不算主语重复）。
  const openings = sentences
    .map((s) => s.replace(/^[“「"'\s]+/u, "").slice(0, isEnglish ? 6 : 2))
    .filter(Boolean);
  const openingCounts = new Map<string, number>();
  for (const o of openings) openingCounts.set(o, (openingCounts.get(o) ?? 0) + 1);
  const topOpening = Math.max(0, ...openingCounts.values());

  // 三字组多样度（只看汉字/字母，标点与空白不参与）。
  const clean = isEnglish
    ? text.toLowerCase().replace(/[^a-z]/gu, "")
    : text.replace(/[^一-龥]/gu, "");
  const grams = new Set<string>();
  const gramTotal = Math.max(0, clean.length - 2);
  for (let i = 0; i < gramTotal; i += 1) grams.add(clean.slice(i, i + 3));

  const perK = text.length / 1000;
  const raw: Readonly<Record<string, number>> = {
    "sentence-length-cv": cv(sentenceLengths),
    "paragraph-length-cv": cv(paragraphLengths),
    "clause-count-cv": cv(clauseCounts),
    "period-density": (text.match(isEnglish ? /\./gu : /。/gu) ?? []).length / perK,
    "mean-sentence-length": sentenceLengths.reduce((a, b) => a + b, 0) / sentenceLengths.length,
    "opening-repeat": openings.length > 0 ? topOpening / openings.length : 0,
    "trigram-diversity": gramTotal > 0 ? grams.size / gramTotal : 0,
  };

  const metrics = HUMAN_BAND.map((band): StyleMetric => {
    const value = raw[band.id] ?? 0;
    const deviation: StyleDeviation =
      value > band.high ? "high" : value < band.low ? "low" : null;
    const bound = deviation === "high" ? band.high : band.low;
    const excess = deviation && bound > 0 ? Math.abs(value - bound) / bound : 0;
    return {
      id: band.id,
      label: band.label,
      value: Math.round(value * 1000) / 1000,
      humanLow: band.low,
      humanHigh: band.high,
      deviation,
      excess: Math.round(excess * 1000) / 1000,
      meaning: band.meaning,
      suggestion: deviation === "high" ? band.tooHigh : deviation === "low" ? band.tooLow : "",
    };
  });

  return {
    metrics,
    outOfBand: metrics.filter((m) => m.deviation !== null).length,
    measurable: true,
  };
}
