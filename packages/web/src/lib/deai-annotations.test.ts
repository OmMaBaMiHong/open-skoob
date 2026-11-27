import { describe, expect, it } from "vitest";
import { buildTianAnnotations, buildZhuqueAnnotations, layoutAnnotations } from "./deai-annotations";
import type { DeAiVerdictResponse, ZhuqueVerdictResponse } from "./api";

const ZHUQUE: ZhuqueVerdictResponse = {
  engine: "zhuque",
  reportVersion: "zhuque-v1",
  softmaxConfidence: 0.99,
  ratioConfidence: 0.712,
  labelsRatio: { human: 0.288, ai: 0.288, suspect: 0.712 },
  usage: { totalTokens: 100, makersTokens: 160 },
  segments: [
    { index: 0, start: 0, end: 5, text: "第一段正文", order: 1, conf: 0.99, tone: "ai" },
    { index: 1, start: 5, end: 10, text: "第二段正文", order: 2, conf: 0.98, tone: "suspect" },
    { index: 2, start: 10, end: 15, text: "第三段正文", order: 3, conf: 0.9, tone: "human" },
  ],
};

const TIAN = {
  detection: {
    issues: [
      { name: "首先/其次/最后", description: "文档式分点", suggestion: "改成自然衔接",
        severity: "high", position: { start: 0, end: 4 }, matchedText: "首先", ruleId: "r1", category: "c" },
      { name: "弱词", description: "值得注意", suggestion: "删掉",
        severity: "low", position: { start: 8, end: 12 }, matchedText: "值得注意", ruleId: "r2", category: "c" },
    ],
  },
  judge: {
    evidence: [
      { quote: "第二段正文", pattern: "翻案腔", category: "叙述姿态", severity: "medium", direction: "ai" },
      { quote: "原文里不存在的引文", pattern: "幽灵引文", category: "句式", severity: "high", direction: "ai" },
    ],
  },
} as unknown as DeAiVerdictResponse;

describe("buildZhuqueAnnotations", () => {
  it("逐段换算成标注，标题带置信度", () => {
    const annotations = buildZhuqueAnnotations(ZHUQUE);
    expect(annotations).toHaveLength(3);
    expect(annotations[0]).toMatchObject({ id: "zq-0", start: 0, end: 5, tone: "ai" });
    expect(annotations[0]?.title).toContain("99%");
    expect(annotations[2]?.tone).toBe("human");
  });
});

describe("buildTianAnnotations", () => {
  it("规则命中按 severity 上色，审校师引文按原文定位", () => {
    const annotations = buildTianAnnotations(TIAN, "首先看看第二段正文和值得注意的地方");
    const byId = new Map(annotations.map((a) => [a.id, a]));
    expect(byId.get("is-0")).toMatchObject({ start: 0, end: 4, tone: "ai" });
    expect(byId.get("is-1")).toMatchObject({ start: 8, end: 12, tone: "muted" });
    expect(byId.get("ev-0")).toMatchObject({ start: 4, end: 9, tone: "ai", title: "翻案腔" });
  });

  it("找不到原文的引文不上标注（标注必须逐字落在原文上）", () => {
    const annotations = buildTianAnnotations(TIAN, "只有规则命中的一段文字");
    expect(annotations.filter((a) => a.id === "ev-0")).toHaveLength(0);
  });

  it("重复出现的审校引文不猜测位置", () => {
    expect(buildTianAnnotations(TIAN, "第二段正文第二段正文").some(annotation => annotation.id === "ev-0")).toBe(false);
  });
});

describe("layoutAnnotations", () => {
  it("切成 明文/标注 交替的片段，覆盖全文", () => {
    const pieces = layoutAnnotations("第一段正文第二段正文第三段正文", buildZhuqueAnnotations(ZHUQUE));
    expect(pieces.map((p) => p.text).join("")).toBe("第一段正文第二段正文第三段正文");
    expect(pieces.filter((p) => p.annotation)).toHaveLength(3);
  });

  it("重叠区间整条丢弃先到的优先，不让两色叠同一段字", () => {
    const pieces = layoutAnnotations("abcdefgh", [
      { id: "a", start: 0, end: 6, tone: "ai", title: "A" },
      { id: "b", start: 4, end: 8, tone: "suspect", title: "B" },
    ]);
    const annotated = pieces.filter((p) => p.annotation);
    // b 与 a 重叠（4 < 6），整条丢弃；6–8 落回明文。
    expect(annotated.map((p) => p.annotation?.id)).toEqual(["a"]);
    expect(pieces.map((p) => p.text).join("")).toBe("abcdefgh");
  });

  it("越界与倒置区间被丢弃", () => {
    const pieces = layoutAnnotations("abc", [
      { id: "x", start: 2, end: 9, tone: "ai", title: "越界" },
      { id: "y", start: 5, end: 2, tone: "ai", title: "倒置" },
    ]);
    expect(pieces.filter((p) => p.annotation)).toHaveLength(0);
  });
});
