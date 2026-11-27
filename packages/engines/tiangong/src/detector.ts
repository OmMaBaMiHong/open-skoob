/**
 * 去 AI 味检测器 — 规则 + 文体计量。
 *
 * 两条腿，缺一条就会误判：
 *
 * 1. **规则/词汇**（{@link DE_AI_RULES} / {@link VOCABULARY_REPLACEMENTS}）
 *    查的是「AI 助手腔」：markdown 标题、编号列表、首先/其次/最后、烂词。
 *    这类特征在**小说正文里几乎不出现**——只靠它，一篇被腾讯朱雀判到
 *    AIGC 0.996 的章节在我们这儿是 0 条词汇违规、72 分「通过」，两边结论相反。
 *
 * 2. **文体计量**（{@link analyzeStylometry}）查的是「可预测性在文本表面的痕迹」：
 *    句长起伏、句号密度、分句节奏、句首重复……对标朱雀真正在测的东西。
 *
 * ⚠️ 分数方向：`score` 是**人味分**，越高越像人写的；朱雀的 AIGC 值相反，
 * 越高越像 AI。为免读反，结果里同时给一个 {@link DeAiDetectionResult.aiRisk}
 * （= 100 - score，越高越像 AI，与朱雀同向）。两者都是**规则+统计的启发式**，
 * 不是模型算出来的 AIGC 概率，不要拿去和朱雀的数值直接比大小。
 *
 * ## 能力上限（别对这个模块抱错期待）
 *
 * 实测把人写小说（90 块）与本项目生成的章节放在一起量「最大越界幅度」：
 *   人类 p95 = 0.337、最大 0.438；我们被朱雀判 0.996 的两章 = 0.420 / 0.357。
 * **两个分布是重叠的。** 把阈值收到能抓住这两章，就会误伤约一成真人小说；
 * 保持现在的宽度，就抓不住它们。这不是参数没调好，是**表层统计的天花板**：
 * 朱雀那类检测器算的是 token 似然（困惑度 / burstiness），文本表面统计
 * 只是它的弱相关投影，复刻不了。
 *
 * 真要拿到可与朱雀对标的数值，唯一的路是**模型侧信号**：用 LLM 取每个 token 的
 * logprob，算困惑度与其方差。本项目已经接了 LLM，这条路是通的，但要额外调用成本，
 * 属于另一个模块的事，不要试图在这里用正则逼近。
 *
 * 所以本模块的定位是：**给作者可执行的修改建议**（哪项指标偏离人类区间多少、
 * 怎么改），不是**判定这段文字是不是 AI 写的**。
 */

import { DE_AI_RULES, VOCABULARY_REPLACEMENTS, type DeAiRule, type DeAiSeverity, type DeAiScope } from "./rules.js";
import { analyzeStylometry, type StylometryResult, type StyleMetric } from "./stylometry.js";
import { analyzeFingerprint, fingerprintAiProbability, STRONG_FINGERPRINTS, type FingerprintResult } from "./fingerprint.js";

export interface DeAiIssue {
  readonly ruleId: string;
  readonly category: string;
  readonly name: string;
  readonly description: string;
  readonly matchedText: string;
  readonly suggestion: string;
  readonly severity: DeAiSeverity;
  readonly position: { start: number; end: number };
  /** 文体计量类问题（ruleId 以 style- 开头）带上原始指标，前端可画区间条。 */
  readonly styleMetric?: StyleMetric;
}

export interface VocabularyIssue {
  readonly tier: 1 | 2 | 3;
  readonly from: string;
  readonly to: string;
  readonly reason: string;
  readonly count: number;
  readonly positions: ReadonlyArray<{ start: number; end: number }>;
}

export interface DeAiDetectionResult {
  readonly issues: ReadonlyArray<DeAiIssue>;
  readonly vocabularyIssues: ReadonlyArray<VocabularyIssue>;
  /** 人味分 0-100，**越高越像人写的**。 */
  readonly score: number;
  /** = 100 - score，**越高越像 AI**（与朱雀同向，避免读反）。启发式，非模型概率。 */
  readonly aiRisk: number;
  /** 文体计量：7 项指标 + 人类语料参照带。文本太短时 measurable=false。 */
  readonly stylometry: StylometryResult;
  /**
   * 文学腔指纹：明喻 / 破折号 / 段末明喻 / 含混套语等密度对照人类小说 p95。
   * 这是抓「写得好的 AI 正文」的那一路——规则与文体统计对它都是零命中。
   */
  readonly fingerprint: FingerprintResult;
  /**
   * 表层综合 AI 概率 0–1：取 aiRisk/100 与指纹概率的较大者。
   * 融合（verdict.ts）用这个当 surface 信号，而不是只看人味分。
   */
  readonly surfaceAiProbability: number;
  readonly summary: {
    readonly totalIssues: number;
    readonly highSeverity: number;
    readonly mediumSeverity: number;
    readonly lowSeverity: number;
    readonly tier1Violations: number;
    readonly tier2Violations: number;
    readonly tier3Violations: number;
    /** 文体指标里落在人类带外的个数。 */
    readonly styleOutOfBand: number;
    /** 强指纹越界项数（≥2 即人类误伤仅 2.3%）。 */
    readonly strongFingerprints: number;
  };
  /**
   * 规则与文体指标都没查出问题。
   *
   * ⚠️ `passed === true` 的意思是「**我们这套表层检测**没发现问题」，
   * **不等于**「能过朱雀/GPTZero 那类模型型 AI 检测」——见文件头「能力上限」。
   * 别把它当作发布前的 AI 检测放行凭据。
   */
  readonly passed: boolean;
}

export interface DetectOptions {
  readonly language?: "zh" | "en" | "auto";
  readonly includeVocabulary?: boolean;
  readonly minSeverity?: DeAiSeverity;
  /**
   * 文体。默认 auto——按对白引号 / markdown 结构自动判。
   * 判错的代价很实在：把小说当文档查，「事实上」「总之」这些正常汉语会被
   * 当成填充词，人写小说也会被判成 AI（见 {@link DeAiScope} 的实测数据）。
   */
  readonly scope?: DeAiScope | "auto";
}

/**
 * 文体自动判别。
 *
 * 小说正文的判据是**对白引号密度**和**缺少文档骨架**：一段有引号对白、
 * 没有 markdown 标题/编号列表的中文，按小说处理。
 */
function detectScope(content: string): DeAiScope {
  const hasDocSkeleton = /(?:^|\n)#{1,6}\s|\n\s*[-*+]\s|\n\s*\d+[.、)]\s/u.test(content);
  const quotes = (content.match(/[“”「」"]/gu) ?? []).length;
  const quoteDensity = quotes / Math.max(1, content.length / 1000);
  if (hasDocSkeleton && quoteDensity < 4) return "doc";
  // 每千字 ≥4 个引号 ≈ 至少一两句对白，散文/小说的稳定特征。
  return quoteDensity >= 4 ? "prose" : hasDocSkeleton ? "doc" : "prose";
}

const SEVERITY_WEIGHTS: Record<DeAiSeverity, number> = {
  high: 10,
  medium: 5,
  low: 2,
};

const TIER_WEIGHTS: Record<1 | 2 | 3, number> = {
  1: 8,
  2: 4,
  3: 1,
};

/**
 * 文体指标越界扣分。
 *
 * 与规则扣分不同，这里**不做长度归一化**：句长起伏、句号密度本身已经是密度量，
 * 再除一次字数会让长章节自动变"好"。每越界一项按 excess 加权扣，
 * 单项封顶避免一个极端值把分数打穿。
 */
const STYLE_DEVIATION_WEIGHT = 14;
const STYLE_DEVIATION_CAP = 22;

function styleDeduction(metrics: ReadonlyArray<StyleMetric>): number {
  let total = 0;
  for (const m of metrics) {
    if (!m.deviation) continue;
    // 刚压线扣一半权重，越界越多扣越狠，单项封顶。
    total += Math.min(STYLE_DEVIATION_CAP, STYLE_DEVIATION_WEIGHT * (0.5 + m.excess));
  }
  return total;
}

export function detectDeAi(content: string, options: DetectOptions = {}): DeAiDetectionResult {
  const language = options.language === "auto" || !options.language
    ? detectLanguage(content)
    : options.language;
  const includeVocabulary = options.includeVocabulary ?? true;
  const scope: DeAiScope = !options.scope || options.scope === "auto"
    ? detectScope(content)
    : options.scope;

  const issues: DeAiIssue[] = [];
  const vocabularyIssues: VocabularyIssue[] = [];

  // 1. Rule detection —— 只跑适用于本文体的规则。
  const rules = DE_AI_RULES.filter(
    (r) => r.languages.includes(language) && (!r.scopes || r.scopes.includes(scope)),
  );
  for (const rule of rules) {
    const matches = content.matchAll(new RegExp(rule.pattern.source, rule.pattern.flags.includes("g") ? rule.pattern.flags : rule.pattern.flags + "g"));
    for (const match of matches) {
      if (match.index !== undefined) {
        issues.push({
          ruleId: rule.id,
          category: rule.category,
          name: rule.name,
          description: rule.description,
          matchedText: match[0],
          suggestion: rule.suggestion,
          severity: rule.severity,
          position: { start: match.index, end: match.index + match[0].length },
        });
      }
    }
  }

  // 2. Vocabulary detection
  if (includeVocabulary) {
    const vocabList = VOCABULARY_REPLACEMENTS.filter((v) => v.language === language);
    for (const vocab of vocabList) {
      const regex = new RegExp(vocab.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), "gi");
      const positions: Array<{ start: number; end: number }> = [];
      let match: RegExpExecArray | null;
      while ((match = regex.exec(content)) !== null) {
        positions.push({ start: match.index, end: match.index + match[0].length });
      }
      if (positions.length > 0) {
        vocabularyIssues.push({
          tier: vocab.tier,
          from: vocab.from,
          to: vocab.to,
          reason: vocab.reason,
          count: positions.length,
          positions,
        });
      }
    }
  }

  // 3. 文体计量：规则查不到的「可预测性」痕迹在这里量。
  const stylometry = analyzeStylometry(content, language);
  // 越界的指标也进 issues —— 前端/改写器只认 issues 列表，不能只塞在
  // stylometry 字段里，否则「问题数 0」和「7 项里 2 项异常」会同时显示。
  for (const metric of stylometry.metrics) {
    if (!metric.deviation) continue;
    const bound = metric.deviation === "high" ? metric.humanHigh : metric.humanLow;
    issues.push({
      ruleId: `style-${metric.id}`,
      category: "stylometry",
      name: metric.label,
      description: metric.meaning,
      matchedText: `${metric.label} ${metric.value}（人类小说区间 ${metric.humanLow}–${metric.humanHigh}，`
        + `${metric.deviation === "high" ? "超出上界" : "低于下界"} ${Math.round(metric.excess * 100)}%）`,
      suggestion: metric.suggestion,
      // 越界超过一半算高危：这个量级的偏离肉眼就能读出机器感。
      severity: metric.excess >= 0.5 ? "high" : metric.excess >= 0.2 ? "medium" : "low",
      position: { start: 0, end: 0 },
      styleMetric: metric,
    });
    void bound;
  }

  // 4. 文学腔指纹：强指纹越界进 issues（前端/改写器只认 issues 列表）。
  const fingerprint = analyzeFingerprint(content);
  for (const metric of fingerprint.metrics) {
    if (metric.excess <= 0) continue;
    const strong = STRONG_FINGERPRINTS.has(metric.id);
    issues.push({
      ruleId: `fingerprint-${metric.id}`,
      category: "fingerprint",
      name: metric.label,
      description: metric.meaning,
      matchedText: `${metric.label} ${metric.value}（人类小说 p95 ≤ ${metric.humanHigh}，超出 ${Math.round(metric.excess * 100)}%）`
        + (metric.samples.length > 0 ? `　例：${metric.samples.slice(0, 3).map((x) => `「${x}」`).join(" ")}` : ""),
      suggestion: metric.suggestion,
      // 单项强指纹越界人类也常中（11.4%），只算 low；≥2 项才升级。
      severity: strong && fingerprint.strongOutOfBand >= 2 ? (metric.excess >= 0.5 ? "high" : "medium") : "low",
      position: { start: 0, end: 0 },
    });
  }

  const score = calculateScore(issues, vocabularyIssues, content.length, stylometry, fingerprint);

  const summary = {
    totalIssues: issues.length,
    highSeverity: issues.filter((i) => i.severity === "high").length,
    mediumSeverity: issues.filter((i) => i.severity === "medium").length,
    lowSeverity: issues.filter((i) => i.severity === "low").length,
    tier1Violations: vocabularyIssues.filter((v) => v.tier === 1).reduce((sum, v) => sum + v.count, 0),
    tier2Violations: vocabularyIssues.filter((v) => v.tier === 2).reduce((sum, v) => sum + v.count, 0),
    tier3Violations: vocabularyIssues.filter((v) => v.tier === 3).reduce((sum, v) => sum + v.count, 0),
    styleOutOfBand: stylometry.outOfBand,
    strongFingerprints: fingerprint.strongOutOfBand,
  };

  const fingerprintProb = fingerprintAiProbability(fingerprint);
  return {
    issues,
    vocabularyIssues,
    score,
    aiRisk: 100 - score,
    stylometry,
    fingerprint,
    surfaceAiProbability: Math.max((100 - score) / 100, fingerprintProb ?? 0),
    summary,
    // 任何一项文体指标越界超过 50%，或有高危规则命中，直接判不通过——
    // 光看总分会被长度归一化稀释掉（2000 字的章节把扣分除以 2）。
    // 强指纹 ≥2 项也直接不通过：那是人类误伤 2.3% 的门槛。
    passed: score >= 70
      && summary.highSeverity === 0
      && fingerprint.strongOutOfBand < 2
      && !stylometry.metrics.some((m) => m.deviation !== null && m.excess >= 0.5),
  };
}

/**
 * 指纹扣分只在**强指纹 ≥2 项**越界时生效（人类误伤 2.3%）。单项越界人类有 11.4% 会中
 * （一段里带个破折号太常见了），只提示不扣分；弱指纹 AUC 0.52–0.72，不扣。
 */
const FINGERPRINT_STRONG_WEIGHT = 12;

function fingerprintDeduction(fp: FingerprintResult): number {
  if (fp.strongOutOfBand < 2) return 0;
  let total = 0;
  for (const m of fp.metrics) {
    if (m.excess <= 0 || !STRONG_FINGERPRINTS.has(m.id)) continue;
    total += Math.min(FINGERPRINT_STRONG_WEIGHT * 1.5, FINGERPRINT_STRONG_WEIGHT * (0.5 + m.excess));
  }
  return total;
}

function calculateScore(
  issues: ReadonlyArray<DeAiIssue>,
  vocabularyIssues: ReadonlyArray<VocabularyIssue>,
  contentLength: number,
  stylometry: StylometryResult,
  fingerprint: FingerprintResult,
): number {
  if (contentLength === 0) return 100;

  let ruleDeduction = 0;
  for (const issue of issues) {
    // 文体 / 指纹问题各自单独计（不做长度归一化），这里不重复扣。
    if (issue.category === "stylometry" || issue.category === "fingerprint") continue;
    ruleDeduction += SEVERITY_WEIGHTS[issue.severity];
  }

  let vocabDeduction = 0;
  for (const issue of vocabularyIssues) {
    if (issue.tier === 1) {
      vocabDeduction += issue.count * TIER_WEIGHTS[1];
    } else {
      const density = issue.count / (contentLength / 1000);
      if (density > 2) {
        vocabDeduction += density * TIER_WEIGHTS[issue.tier];
      }
    }
  }

  // 规则/词汇按密度归一（长文本命中多是正常的）；文体指标本身已是密度量，
  // 再除一次会让长章节自动"变好"，所以直接扣。
  const lengthFactor = Math.max(1, contentLength / 1000);
  const ruleScore = ((ruleDeduction + vocabDeduction) / lengthFactor) * 2;
  const styleScore = styleDeduction(stylometry.metrics);
  const fpScore = fingerprintDeduction(fingerprint);
  const score = Math.max(0, Math.min(100, 100 - ruleScore - styleScore - fpScore));
  return Math.round(score);
}

function detectLanguage(content: string): "zh" | "en" {
  const chineseChars = (content.match(/[\u4e00-\u9fa5]/g) ?? []).length;
  const totalChars = content.length;
  return chineseChars / Math.max(totalChars, 1) > 0.1 ? "zh" : "en";
}

export function quickDetect(content: string, threshold: number = 70): boolean {
  const result = detectDeAi(content);
  return result.score >= threshold;
}
