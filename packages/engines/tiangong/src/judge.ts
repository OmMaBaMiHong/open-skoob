/**
 * AI 特征审校师 —— 用一台 chat 模型**读**文本、判 AI 特征。
 *
 * 为什么要这一层：
 *
 *   - 规则 + 文体统计（detector.ts）查的是表层痕迹，判不了精心生成的小说正文；
 *   - 困惑度层（perplexity.ts）是朱雀那条路，但要一台能回 prompt logprobs 的
 *     打分模型（vLLM/SGLang），**chat-only 的 DeepSeek 做不了**。
 *
 * 用户在「设置 → 模型路由 → 天工AI检测」里配的是一台 chat 模型（例如
 * deepseek-v4-pro）。它做不了 teacher forcing，但完全可以当**审校师**：
 * 把写书侧沉淀下来的去 AI 味知识（writer-prompts 的铁律、deslop-zh 的 11 条
 * 语料实测规则、ai_patterns 的模板句库）喂给它当判据，让它逐条找证据、给概率。
 *
 * 这一层与困惑度层互补：困惑度看「可预测性」，审校师看「写法」——
 * 一段用强模型精心润色过、困惑度正常的文本，仍会在写法上露馅（翻案腔、
 * 叙述者替读者下结论、情绪直白标签……）；反过来，人写但赶稿的文本也可能
 * 命中几条模式，所以审校师被明确要求「命中规则是证据不是结论」，并且要给
 * 反向证据（人味特征）。
 *
 * 本文件只做纯逻辑：采样 → 拼 prompt → 解析 JSON。发请求由调用方注入 `chat`。
 */

import { analyzeFingerprint, formatFingerprintReport, type FingerprintResult } from "./fingerprint.js";

export interface JudgeEvidence {
  /** 原文引文（≤ 40 字），前端高亮用。 */
  readonly quote: string;
  /** 命中的模式名（翻案腔 / 情绪直白标签 / 叙述者下结论 …）。 */
  readonly pattern: string;
  /** 模式所属维度。 */
  readonly category: "句式" | "词汇" | "叙述姿态" | "结构" | "节奏" | "人味";
  readonly severity: "high" | "medium" | "low";
  /** 方向：AI 证据，还是人味证据（反向）。 */
  readonly direction: "ai" | "human";
}

export interface JudgeVerdict {
  /** AI 生成概率 0-1，越高越像 AI（与朱雀同向）。 */
  readonly aiProbability: number;
  readonly confidence: "low" | "medium" | "high";
  /** 一两句话的总评。 */
  readonly summary: string;
  readonly evidence: ReadonlyArray<JudgeEvidence>;
  /** 每千字 AI 模式命中密度（审校师自报，用于对照 chapter-quality-gate 的 ≤5/千字门槛）。 */
  readonly patternDensityPerK: number | null;
  /** 实际送审的字数（长文只送采样）。 */
  readonly sampledChars: number;
  /** 用的哪台模型。 */
  readonly model: string | null;
}

export interface JudgeOptions {
  readonly language?: "zh" | "en";
  /** 送审上限（字符）。超过时首/中/尾三段采样。默认 6000。 */
  readonly maxChars?: number;
  readonly model?: string;
}

/** 送审字数上限。审校师读太长会漏；三段采样已经覆盖开头 / 中段 / 收尾的写法。 */
export const JUDGE_MAX_CHARS = 6000;

/**
 * 长文采样：首 / 中 / 尾各取三分之一。
 *
 * 只取开头会被「开头精修、后面放飞」的文本骗过；只取尾段则相反。
 * 三段拼接时用分隔符标出，避免审校师把断口当成节奏问题。
 */
export function sampleForJudge(content: string, maxChars: number = JUDGE_MAX_CHARS): string {
  const text = content.trim();
  if (text.length <= maxChars) return text;
  const part = Math.floor(maxChars / 3);
  const mid = Math.floor(text.length / 2 - part / 2);
  const head = text.slice(0, part);
  const middle = text.slice(mid, mid + part);
  const tail = text.slice(text.length - part);
  return `${head}\n\n〔……中略……〕\n\n${middle}\n\n〔……中略……〕\n\n${tail}`;
}

/**
 * 审校师判据 —— 写书侧沉淀下来的去 AI 味知识，按维度整理。
 *
 * 来源：
 *   - writer-prompts.ts「去AI味铁律」「反例→正例对照」
 *   - .skoob/skills/deslop-zh：11 条语料实测规则（300 篇 AI 样本 vs 人类语料）
 *   - .skoob/skills/deslop-zh/references/ai_patterns.yaml：模板句库
 *   - .skoob/skills/chapter-quality-gate：「命中规则是证据不是结论」
 */
const ZH_CRITERIA = `## 判据（按证据强度排序）

### A. 句式（语料实测，AI 频率倍率见括号）
1. 翻案腔（最强证据）：「不是…而是」「并非…而是」「与其说…不如说」「看似…实则」「你以为…其实」「说到底」。AI 0.70/千字，人类极少。
2. 破折号「——」制造停顿后揭晓、或插无必要补充（3×；DeepSeek 尤甚）。
3. 提示语引冒号：「一句话总结」「核心是」「关键在于」「本质上」「换句话说」后接冒号（3.8×）；一行以冒号结尾紧接列表的空转句（9×）。
4. 相邻句结构同款：连续两句以上逗号数相同、成分顺序相同、长度接近（2×）；固定三拍排比「A，B，C。」。
5. 顿号罗列过密：一个分句内 ≥2 个顿号连起 ≥3 项并列（1.8×）。
6. 翻译腔五种：中心名词前修饰 >15 字或「的」连用；「当…时」完整从句；「对于…来说 / 就…而言」话题壳；句首「然而 / 因此 / 此外 / 总而言之」当路标；「这意味着 / 这表明」复述句。
7. 段首零主语评论：非首段以「值得注意的是 / 关键在于 / 问题在于 / 意味着」开头且无「这 / 那」回指（4×）。

### B. 叙述姿态（小说正文最露馅的地方）
8. 叙述者替读者下结论：「这一刻他终于明白了什么是真正的力量」「显然，对方低估了他」「他知道，这将是改变命运的一战」。人写小说让读者自己从动作里读出来。
9. 分析报告式术语混进正文或内心独白：「核心动机」「信息边界」「信息落差」「核心风险」「利益最大化」「当前处境」。
10. 情绪直白标签：「他感到非常愤怒」「她心里很悲伤」「他感到一阵恐惧」；群像一律「全场震惊」。人写用具体动作和身体细节外化。
11. 空洞形容词堆砌：「那双眼睛充满了智慧和深邃」「内心充满了矛盾和挣扎」。

### C. 词汇（模板句库）
12. 高危模板句：嘴角微微上扬 / 心中涌起一股 / 眼神中闪过一丝 / 值得注意的是 / 总而言之 / 不禁感叹。
13. 转折惊讶标记词密度：仿佛、忽然、竟、竟然、猛地、猛然、不禁、宛如 —— 人写小说约每 3000 字 1 次，AI 常一段里就出现好几次。
14. 过度修饰副词：不禁 / 不由得 / 下意识地 / 缓缓地 / 轻轻地 / 深深地 / 微微；「仿佛…一样」「如同…一般」比喻壳。
15. 「了」字连用削弱节奏：「他走了过去，拿了杯子，喝了一口水」。
16. 理想化拟人喻体：「像一位永不疲倦的守护者」「相当于一个全能的管家」（7.3×）。

### D. 结构与节奏
17. 同一体感 / 意象连续渲染超过两轮，原地打转不推进。
18. 每段等长的豆腐块；句长高度均一；连续多句用同一主语（人名 / 「他」）起句。
19. 材料稀薄：只有「显著提升」「大量」「众多」这类概括词，没有具体数字、时间锚点、具体到人的细节（AI 数字密度约为人类三分之一）。
20. 「首先…其次…最后」「总而言之」的报告骨架出现在叙事里。

### F. 文学腔 AI（没有模板句也会露馅的那种——本项目实测最常见）
21. 明喻密度：每段都要打一个比方，「像 / 像是 / 仿佛 / 如同」每千字 ≥3 次（人类小说 p95 = 2.9，AI 中位数 7.0）。
22. 段末明喻收束：段落以「……，像是有什么东西在吹。」这种比方定格收尾，占比 ≥15%。
23. 破折号「——」每千字 ≥1 次（人类 p95 = 0.96，AI 中位数 4.7）。
24. 含混套语代替具体：「有什么东西 / 说不清的 / 若有若无 / 某种 / 难以言喻」每千字 ≥0.5 次。
25. 假精确：「六点十七分」「停了两秒」「多看了三遍」这类数字看似具体，实则全是随手填的、彼此不关联、不再被用到的数字。
26. 氛围配额：每个场景标配一嗅一听一触（「一股潮气」「一丝甜」「一线光」），感官不推动任何事。
27. 「可 / 却」转折成瘾：「可方雨晴说在那里等他」「却不是笑」——每段一个让步转折。
上面这些数字由系统**确定性地数好**了，见「客观统计」一节；以统计为准，别凭印象。

### E. 人味特征（反向证据，必须同样认真找）
- 口语化转折：「哪有那么便宜的事」「他确实强，可对面那个老东西更脏」。
- 具体到人的细节、方言、口头禅、不规整的自然重复、半截话、问句。
- 长短句剧烈起伏，短句成段，信息密度高（数字 / 时间 / 地名 / 物件）。
- 情绪用动作外化：「他捏碎了手中的茶杯」「老陈的烟掉在了裤子上」。
- 叙述者克制，不解释，不总结。`;

const ZH_ANTI_PATTERNS = `## 不许犯的错（实测站不住的判断）
- 语法干净、没有错别字 ≠ AI。别因为「写得工整」就判 AI。
- **短句独立成段、长短句交替、「忽然 / 猛地」不是人味证据**：人类网文的一行短段比 AI 更多（人类占比中位 0.20，AI 0.19），「忽然」人类用得也不少。文学腔 AI 恰恰擅长这种「克制的节奏感」，别被它骗成人味。
- 细节具体 ≠ 人味。要看细节是否**被后文使用**、是否彼此关联；随手填的精确数字是假具体。
- 正文里的「首先…其次」、问句、设问、比喻、被动句、名词化：人类用得不比 AI 少，**不算证据**。
- 命中一两条规则是证据不是结论。人类赶稿、二语写作、生疏题材会写出和 AI 一样的形状。
- 反过来，一篇文本可能没有任何模板句，但通篇「叙述者替读者下结论 + 情绪直白标签 + 句式均一」——这才是精心生成的正文露馅的方式，要给高概率。`;

const ZH_SCALE = `## 概率标尺（与腾讯朱雀 AIGC 值同向：越高越像 AI）
- 0.00–0.20：人味证据充分，AI 模式零星或没有 → 人工特征。
- 0.20–0.50：有几处 AI 模式但人味证据更强，或文本太短判不准 → 偏人工。
- 0.50–0.80：AI 模式明显多于人味证据，或叙述姿态整体像 AI → 疑似 AI。
- 0.80–0.99：多个维度同时命中、密度高、几乎没有反向证据 → 高度疑似。
- ≥0.99：只在证据压倒性、且找不到任何人味特征时给。`;

const EN_CRITERIA = `## Criteria
A. Syntax: "not X but Y" reversal framing; em-dash reveals; "the key is:"-style colon lead-ins; adjacent sentences with identical structure; rule-of-three lists; signpost openers ("However,", "Moreover,", "In conclusion,").
B. Narrative stance: narrator drawing conclusions for the reader ("In that moment he finally understood…"); analytic jargon inside a character's head; emotion labels ("he felt very angry") instead of physical action; "everyone was shocked".
C. Vocabulary: stock phrases (a smile tugged at the corner of his lips; a flicker of something in his eyes; "It's worth noting"; "delve", "tapestry", "testament"); intensifier density (suddenly, seemingly, as if).
D. Structure/rhythm: uniform paragraph and sentence length; same subject opening consecutive sentences; abstract summary words with no concrete numbers, times, places or objects.
E. Human evidence (look for it just as hard): colloquial turns, dialect, verbal tics, ragged repetition, fragments, questions, high concrete-detail density, emotion externalised as action, a restrained narrator.

## Do not
- Treat clean grammar as evidence of AI. Do not count questions, metaphors, passives or nominalisations as evidence.
- Treat one or two hits as a verdict. Rushed or second-language human writing produces the same shapes.

## Scale (same direction as commercial AIGC detectors: higher = more AI-like)
0–0.2 human; 0.2–0.5 leaning human; 0.5–0.8 suspected AI; 0.8–0.99 strongly suspected; ≥0.99 only with overwhelming evidence and no human traits.`;

export function buildJudgePrompt(
  sample: string,
  language: "zh" | "en" = "zh",
  fingerprint?: FingerprintResult,
): string {
  const stats = fingerprint
    ? `\n## 客观统计（系统对全文确定性计数，LLM 数不准，以此为准）\n${formatFingerprintReport(fingerprint)}\n`
      + (fingerprint.strongOutOfBand >= 2
        ? `⚠ 强指纹 ${fingerprint.strongOutOfBand} 项越界：语料实测这种情况人类只占 2.3%。除非你能指出压倒性的人味证据，aiProbability 不应低于 0.6。\n`
        : "")
    : "";
  if (language === "en") {
    return `You are an AI-writing feature auditor for fiction. Read the passage, collect evidence for AND against AI generation using the criteria, then output ONE JSON object and nothing else.

${EN_CRITERIA}
${stats}
## Output (strict JSON, no markdown fence)
{"aiProbability":0.00,"confidence":"low|medium|high","summary":"one or two sentences","patternDensityPerK":0.0,"evidence":[{"quote":"verbatim ≤40 chars","pattern":"name","category":"句式|词汇|叙述姿态|结构|节奏|人味","severity":"high|medium|low","direction":"ai|human"}]}
- 4 to 12 evidence items; quotes must be verbatim substrings of the passage.
- patternDensityPerK = AI-pattern hits per 1000 characters of the passage.

## Passage
<<<
${sample}
>>>`;
  }
  return `你是「AI 特征审校师」，专审小说正文。任务：通读下面这段文字，按判据**同时**收集 AI 证据和人味证据，然后只输出一个 JSON 对象。

${ZH_CRITERIA}

${ZH_ANTI_PATTERNS}

${ZH_SCALE}
${stats}
## 输出（严格 JSON，不要 markdown 围栏，不要多余文字）
{"aiProbability":0.00,"confidence":"low|medium|high","summary":"一两句总评，说清楚概率主要由哪几条证据决定","patternDensityPerK":0.0,"evidence":[{"quote":"原文逐字引文，≤40 字","pattern":"模式名","category":"句式|词汇|叙述姿态|结构|节奏|人味","severity":"high|medium|low","direction":"ai|human"}]}
- evidence 给 4–12 条，AI 证据和人味证据都要有（找不到人味证据也要明说）；quote 必须是原文里逐字存在的片段。
- patternDensityPerK = AI 模式命中数 ÷（正文字数 / 1000）。
- 段落间的「〔……中略……〕」是采样断口，不是原文，不要当节奏问题。

## 正文
<<<
${sample}
>>>`;
}

const CATEGORIES = new Set(["句式", "词汇", "叙述姿态", "结构", "节奏", "人味"]);

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

/** 从模型回复里抠出第一个 JSON 对象（模型偶尔会包围栏或加一句话）。 */
function extractJson(raw: string): string | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/u);
  const body = fenced?.[1] ?? raw;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  return body.slice(start, end + 1);
}

/**
 * 解析审校师回复。格式错、概率缺失时抛错——宁可这一路信号缺席，
 * 也不把一个解析失败的默认值混进融合。
 */
export function parseJudgeResponse(raw: string, sample?: string): Omit<JudgeVerdict, "model" | "sampledChars"> {
  const json = extractJson(raw);
  if (!json) throw new Error("审校师没有返回 JSON。");
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(json) as Record<string, unknown>;
  } catch {
    throw new Error("审校师返回的 JSON 无法解析。");
  }
  const p = Number(parsed.aiProbability);
  if (!Number.isFinite(p)) throw new Error("审校师没有给出 aiProbability。");

  const conf = parsed.confidence;
  const confidence: JudgeVerdict["confidence"] =
    conf === "high" || conf === "medium" || conf === "low" ? conf : "medium";

  const rawEvidence = Array.isArray(parsed.evidence) ? parsed.evidence : [];
  const evidence: JudgeEvidence[] = [];
  for (const e of rawEvidence) {
    if (!e || typeof e !== "object") continue;
    const item = e as Record<string, unknown>;
    const quote = typeof item.quote === "string" ? item.quote.trim() : "";
    const pattern = typeof item.pattern === "string" ? item.pattern.trim() : "";
    if (!pattern) continue;
    // 引文必须真在原文里——审校师偶尔会「改写着引」，那样前端高亮会落空，
    // 也说明它没有严格读文本。这种证据降级保留（quote 清空），不整条丢掉。
    const verified = quote && (!sample || sample.includes(quote)) ? quote : "";
    const category = CATEGORIES.has(String(item.category)) ? (item.category as JudgeEvidence["category"]) : "句式";
    const severity = item.severity === "high" || item.severity === "low" ? item.severity : "medium";
    const direction = item.direction === "human" || category === "人味" ? "human" : "ai";
    evidence.push({ quote: verified, pattern, category, severity, direction });
  }

  const density = Number(parsed.patternDensityPerK);
  return {
    aiProbability: clamp01(p > 1 && p <= 100 ? p / 100 : p),
    confidence,
    summary: typeof parsed.summary === "string" ? parsed.summary.trim() : "",
    evidence,
    patternDensityPerK: Number.isFinite(density) && density >= 0 ? Math.round(density * 100) / 100 : null,
  };
}

/**
 * 跑一次审校。`chat` 由调用方注入（路由层用项目 LLM 配置 + 「天工AI检测」路由覆盖）。
 */
export async function judgeAiFeatures(
  content: string,
  chat: (prompt: string) => Promise<string>,
  options: JudgeOptions = {},
): Promise<JudgeVerdict> {
  const language = options.language ?? detectLanguage(content);
  const sample = sampleForJudge(content, options.maxChars ?? JUDGE_MAX_CHARS);
  // 指纹统计跑全文（不是采样）：密度是全文量，采样会失真。
  const fingerprint = language === "zh" ? analyzeFingerprint(content) : undefined;
  const raw = await chat(buildJudgePrompt(sample, language, fingerprint));
  const parsed = parseJudgeResponse(raw, sample);
  return { ...parsed, sampledChars: sample.length, model: options.model ?? null };
}

function detectLanguage(content: string): "zh" | "en" {
  const chineseChars = (content.match(/[一-龥]/g) ?? []).length;
  return chineseChars / Math.max(content.length, 1) > 0.1 ? "zh" : "en";
}
