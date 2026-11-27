/**
 * 文学腔指纹的定向改写 —— 写书侧的成稿门禁。
 *
 * 位置：正文写完 → 连续性审计/修订 → **本步** → 落盘。
 *
 * 为什么不靠提示词一次写对：破折号、明喻、转折词的可数红线在写书规范里写得明明白白
 * （见 `creation-loop/skills/小说正文-Skill.md` 的「去AI味写作规范」，具体数值以那份为准），
 * 可实测 623 章 AI 正文里破折号中位数 4.7/千字、明喻 7.0/千字。
 * 模型对「不要 X」类禁令的遵守率就是这么低。**能数的东西必须数，数出来超了就改**。
 *
 * 改写原则沿用 deslop-zh 的四条红线：信息守恒、白名单式（只改命中的句子）、结构不动、
 * 风格文档优先。改完重新计数，指纹没降、或字数掉超 20%，一律不采纳。
 */
import { analyzeFingerprint, formatFingerprintReport, STRONG_FINGERPRINTS, type FingerprintResult } from "./fingerprint.js";

export interface FingerprintRewriteResult {
  readonly content: string;
  /** 是否采纳了改写稿。 */
  readonly applied: boolean;
  readonly before: FingerprintResult;
  readonly after: FingerprintResult | null;
  readonly reason: string;
}

export interface FingerprintRewriteOptions {
  /** 强指纹越界项数达到这个数才触发改写。默认 2（人类误伤 2.3% 的门槛）。 */
  readonly threshold?: number;
  /** 改写稿最少保留原字数的比例。默认 0.8。 */
  readonly minLengthRatio?: number;
}

/** 强指纹越界项数达到这个数就要改。 */
export const FINGERPRINT_GATE_THRESHOLD = 2;

export function needsFingerprintRewrite(
  result: FingerprintResult,
  threshold: number = FINGERPRINT_GATE_THRESHOLD,
): boolean {
  return result.measurable && result.strongOutOfBand >= threshold;
}

export function buildFingerprintRewritePrompt(content: string, result: FingerprintResult): string {
  const offenders = result.metrics.filter((m) => m.excess > 0);
  const strong = offenders.filter((m) => STRONG_FINGERPRINTS.has(m.id));
  const targets = strong.map((m) =>
    `- **${m.label}**：现在 ${m.value}，要压到 ${m.humanHigh} 以下。${m.suggestion}`
    + (m.samples.length > 0 ? `\n  命中处（全部要处理，不止这几条）：${m.samples.map((s) => `「${s}」`).join("、")}` : ""),
  ).join("\n");
  const weak = offenders.filter((m) => !STRONG_FINGERPRINTS.has(m.id)).map((m) => `- ${m.label}：${m.value}（上界 ${m.humanHigh}）。${m.suggestion}`).join("\n");

  return `你是小说修订师。下面这章正文的「文学腔指纹」超出了人类小说的分布，要做**定向减量改写**，不是重写。

## 客观统计
${formatFingerprintReport(result)}

## 必须压下去的指标
${targets}
${weak ? `\n## 顺手处理（不强制）\n${weak}\n` : ""}
## 改法（按优先级）
1. 明喻：每个场景最多留 1 处真正点亮画面的。其余的「像 / 像是 / 仿佛 / 如同」句，换成精确动词、具体动作，或直接写那个感官本身。「灯光白得发青」比「灯光像死人的脸」好。
2. 段末明喻收束：段落最后一句如果是比方，改成一个具体动作或物件定格，或者直接删掉那句。
3. 破折号「——」：全部去掉。改逗号、句号，或把补充直接写成一句。
4. 含混套语「有什么东西 / 说不清的 / 若有若无 / 某种 / 难以言喻 / 莫名」：写清楚是什么，写不清楚就删。
5. 顺手：删「忽然 / 猛地 / 不禁」，让动作自己快；「一股 / 一丝 / 一线 + 感官」的公式句能删就删。

## 四条红线（违反任何一条，改写作废）
1. **信息守恒**：人名 / 地名 / 数字 / 时间 / 对白内容 / 因果 / 动机一个都不许加、不许删、不许改。
2. **白名单式**：只动命中上面指标的句子，没命中的句子**逐字保留**。不润色、不换词、不调语气。
3. **结构不动**：段落数量与顺序、对白位置、章节标题原样。
4. **字数守恒**：改后字数不得少于原文的 85%。删掉的比喻要用具体动作或感官补回，不是删了就完。

## 输出
只输出改写后的完整正文（含章节标题行），不要任何说明、不要 markdown 围栏。

## 原文
<<<
${content}
>>>`;
}

function stripFence(raw: string): string {
  const m = raw.match(/```(?:markdown|md|text)?\s*([\s\S]*?)```/u);
  return (m?.[1] ?? raw).trim();
}

/**
 * 跑一轮定向改写并验收。`chat` 由调用方注入（creation-cycle 用写书模型；路由层用会员改写模型）。
 */
export async function rewriteFingerprint(
  content: string,
  chat: (prompt: string) => Promise<string>,
  options: FingerprintRewriteOptions = {},
): Promise<FingerprintRewriteResult> {
  const threshold = options.threshold ?? FINGERPRINT_GATE_THRESHOLD;
  const minRatio = options.minLengthRatio ?? 0.8;
  const before = analyzeFingerprint(content);
  if (!needsFingerprintRewrite(before, threshold)) {
    return { content, applied: false, before, after: null, reason: `强指纹 ${before.strongOutOfBand} 项越界，未达门槛 ${threshold}，不改。` };
  }
  const raw = await chat(buildFingerprintRewritePrompt(content, before));
  const rewritten = stripFence(raw);
  if (!rewritten) {
    return { content, applied: false, before, after: null, reason: "改写稿为空，保留原稿。" };
  }
  const after = analyzeFingerprint(rewritten);
  const lengthRatio = rewritten.replace(/\s/gu, "").length / Math.max(1, content.replace(/\s/gu, "").length);
  if (lengthRatio < minRatio) {
    return { content, applied: false, before, after, reason: `改写稿字数只剩 ${Math.round(lengthRatio * 100)}%（下限 ${Math.round(minRatio * 100)}%），疑似删改过度，保留原稿。` };
  }
  if (after.strongOutOfBand >= before.strongOutOfBand) {
    return { content, applied: false, before, after, reason: `改写后强指纹 ${after.strongOutOfBand} 项未降（改前 ${before.strongOutOfBand}），保留原稿。` };
  }
  return {
    content: rewritten,
    applied: true,
    before,
    after,
    reason: `强指纹 ${before.strongOutOfBand} → ${after.strongOutOfBand} 项越界，字数保留 ${Math.round(lengthRatio * 100)}%。`,
  };
}
