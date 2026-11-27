/**
 * 文体计量 + 规则文体作用域的回归锁。
 *
 * 锁住的是两条踩过的坑：
 *   1. 规则只按「AI 助手腔」写，拿去查小说正文会把**人写小说**判成 AI
 *      （改前：三部人写小说 90 块全判不通过，均分 20–39）；
 *   2. 规则完全不看节奏，一篇被朱雀判 AIGC 0.996 的章节在我们这儿
 *      0 条问题、72 分通过 —— 文体指标必须把它的句号密度量出来。
 */
import { describe, it, expect } from "vitest";
import { detectDeAi } from "../detector.js";
import { analyzeStylometry } from "../stylometry.js";

/** 人写小说片段（《无限恐怖》zhttty 开篇，节选）。 */
const HUMAN_PROSE = `郑吒一直觉得自己死在现实中，上班下班，吃饭排泄，睡觉醒来，他不知道自己的意义何在，绝不会在于主任那张肥油直冒的笑脸里，绝对不会在于酒吧结识的所谓白领女子体内，也绝对不会在于这个一望无边的钢铁丛林——现代化都市中。
郑吒觉得自己快腐烂了，从二十四岁一直腐烂到老，然后化为泥土变成一个名字，不，连一个名字都不会存在，因为没有人会记得你，谁也不会记得一个小小的白领，无论他是真正高雅，还是故做小资，他只是这尘世间的一粒尘土。
他想改变些什么，他想有自己的意义……
"想明白生命的意义吗？想真正的……活着吗？"
郑吒今天在公司打开电脑时，电脑屏幕上忽然弹出了这么一句话，这分明就是某个不成熟黑客想要吸引人的小把戏，无论选择是或否，其实都是将病毒下载下来的结果，郑吒嗤笑着打算将其关闭，但是在他手指碰到鼠标时，一种奇特的心悸让他停了下来。
"实际上，我从来没有想过这种问题。"他喃喃自语，总之，这一切都太荒谬了，事实上他连自己明天要做什么都不清楚。
郑吒心中一阵迷茫，一种无法用语言形容的吸引力，让他将手指放在了鼠标左键上，然后他在YES上轻轻一点，瞬间，他失去了知觉……`;

/** 助手腔文档片段：这才是规则库真正的目标。 */
const ASSISTANT_DOC = `# 关于该方案的分析

首先，我们需要深入探讨这个问题的核心。
其次，全面分析各方因素后可以发现，这是一个具有里程碑式的转折点。

- 事实上，该方案前所未有
- 实际上，它体现了深远的意义，这种影响不言而喻

综上所述，毋庸置疑，这是一个划时代的突破。`;

describe("规则文体作用域", () => {
  it("人写小说不该被判成 AI（改前这里是 20–39 分、直接不通过）", () => {
    const r = detectDeAi(HUMAN_PROSE, { language: "zh" });
    expect(r.score).toBeGreaterThanOrEqual(70);
    // 「事实上」「实际上」「总之」在小说对白里是正常汉语，不该记问题。
    const filler = r.issues.filter((i) => ["language-4", "communication-4", "ai-fingerprint-3"].includes(i.ruleId));
    expect(filler).toEqual([]);
  });

  it("同一批词出现在助手腔文档里，照样要抓", () => {
    const r = detectDeAi(ASSISTANT_DOC, { language: "zh", scope: "doc" });
    expect(r.issues.some((i) => i.ruleId === "language-4")).toBe(true);
    expect(r.score).toBeLessThan(70);
  });

  it("文体自动判别：有对白引号的按小说，有 markdown 骨架的按文档", () => {
    // 显式指定 doc 会让填充词规则生效；auto 判成 prose 则不生效。
    expect(detectDeAi(HUMAN_PROSE, { language: "zh", scope: "doc" }).issues
      .some((i) => i.ruleId === "language-4")).toBe(true);
    expect(detectDeAi(HUMAN_PROSE, { language: "zh" }).issues
      .some((i) => i.ruleId === "language-4")).toBe(false);
  });

  it("meta-4 只认行首的列表脚手架，不认对白里的「总之」「最后」", () => {
    const dialogue = `他摊手道："总之，我怀疑这个空间和基因锁有关。"\n"最后一类免疫力强度，这一项其实也很重要。"张杰补充。`;
    expect(detectDeAi(dialogue, { language: "zh" }).issues.some((i) => i.ruleId === "meta-4")).toBe(false);
    const scaffold = `首先，明确目标。\n其次，拆解步骤。`;
    expect(detectDeAi(scaffold, { language: "zh", scope: "doc" }).issues.some((i) => i.ruleId === "meta-4")).toBe(true);
  });

  it("间隔号 · 是合法中文标点，不算格式修饰", () => {
    const r = detectDeAi("列奥纳多·迪卡普里奥走进了房间，他看了看四周。", { language: "zh" });
    expect(r.issues.some((i) => i.ruleId === "structure-1")).toBe(false);
  });

  it("meta-3（任何两逗号的句子都算过度抛光）已删除，不要加回来", () => {
    const r = detectDeAi(HUMAN_PROSE, { language: "zh" });
    expect(r.issues.some((i) => i.ruleId === "meta-3")).toBe(false);
  });
});

describe("analyzeStylometry", () => {
  it("句号密度畸高会被量出来并落在人类区间外", () => {
    // 每句都极短 —— 「短句快切」被机械执行时的样子。
    const chopped = Array.from({ length: 40 }, (_, i) => `他停下。她看他。风很冷。第${i}次。`).join("\n");
    const s = analyzeStylometry(chopped, "zh");
    const period = s.metrics.find((m) => m.id === "period-density");
    expect(period?.deviation).toBe("high");
    expect(period?.value).toBeGreaterThan(period!.humanHigh);
  });

  it("人写小说的各项指标基本落在人类区间内", () => {
    const s = analyzeStylometry(HUMAN_PROSE, "zh");
    expect(s.measurable).toBe(true);
    // 7 项里最多一两项越界属正常（参照带是 p05/p95，本来就留了 10% 的尾）。
    expect(s.outOfBand).toBeLessThanOrEqual(2);
  });

  it("文本太短时不出指标，而不是给一个假的结论", () => {
    const s = analyzeStylometry("很短。就两句。", "zh");
    expect(s.measurable).toBe(false);
    expect(s.metrics).toEqual([]);
  });

  it("越界指标会进 issues 列表，并带上原始指标供前端画区间", () => {
    const chopped = Array.from({ length: 40 }, () => "他停下。她看他。风很冷。").join("\n");
    const r = detectDeAi(chopped, { language: "zh" });
    const styleIssue = r.issues.find((i) => i.ruleId === "style-period-density");
    expect(styleIssue).toBeDefined();
    expect(styleIssue?.styleMetric?.humanHigh).toBeGreaterThan(0);
    expect(r.summary.styleOutOfBand).toBeGreaterThan(0);
  });
});

describe("分数方向", () => {
  it("aiRisk 与 score 反向（朱雀同向，避免读反）", () => {
    const r = detectDeAi(HUMAN_PROSE, { language: "zh" });
    expect(r.aiRisk).toBe(100 - r.score);
  });
});
