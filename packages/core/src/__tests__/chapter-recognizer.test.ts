import { describe, expect, it } from "vitest";
import { recognizeChapters } from "../utils/chapter-recognizer.js";

/** 造一章标准正文。 */
function chapter(n: number, chars = 2000): string {
  const header = n === 1 ? "楔子\n" : "";
  const body = `第${n}章的内容。`.repeat(Math.ceil(chars / 8));
  return `${header}${body}\n`;
}

describe("chapter recognizer", () => {
  it("标准「第N章」书：全部识别，规则选举命中行首锚定族", () => {
    const text = Array.from({ length: 20 }, (_, i) => `第${i + 1}章 初入江湖\n\n${chapter(i + 1)}`).join("\n");
    const { chapters, report } = recognizeChapters(text);
    // 独立的「楔子」行是合法的章节标记（Legado 同款语义）：第1章标题行 + 楔子章 + 其余 19 章 = 21
    expect(chapters.length).toBe(21);
    expect(chapters[0]!.title).toContain("第1章");
    expect(chapters[1]!.title).toContain("楔子");
    expect(report.chapterCount).toBe(21);
    expect(report.maxChapterChars).toBeLessThan(15_000);
    expect(report.oversizeSplits).toBe(0);
  });

  it("「第 1 章」带空格变体：旧切分器漏认的格式，识别器正常分章", () => {
    const text = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 章 风起\n\n正文内容。`.repeat(1)).join("\n");
    const { chapters, report } = recognizeChapters(text);
    expect(chapters.length).toBeGreaterThanOrEqual(12);
    expect(report.ruleName).not.toContain("无标题");
  });

  it("序章/楔子/番外计入章节；卷标题标记 isVolume 且不参与逐章", () => {
    const text = [
      "楔子",
      "三十年前……",
      "第一卷 出山",
      "第1章 下山",
      "正文。",
      "第2章 入世",
      "正文。",
      "番外 新年快乐",
      "正文。",
    ].join("\n");
    const { chapters, report } = recognizeChapters(text);
    const titles = chapters.map((c) => c.title);
    expect(titles.some((t) => t.includes("楔子"))).toBe(true);
    expect(titles.some((t) => t.includes("番外"))).toBe(true);
    const volume = chapters.find((c) => c.title.includes("第一卷"));
    expect(volume?.isVolume).toBe(true);
    expect(report.chapterCount).toBeGreaterThanOrEqual(4);
  });

  it("文件头目录块：密集假匹配不参与选举，目录归入前言而非撕成碎章", () => {
    const toc = Array.from({ length: 60 }, (_, i) => `第${i + 1}章 标题${i + 1}....${i + 1}`).join("\n");
    const body = Array.from({ length: 15 }, (_, i) => `第 ${i + 1} 章 风起\n\n正文内容。`).join("\n");
    const { chapters, report } = recognizeChapters(`${toc}\n\n${body}`);
    // 目录碎章收口为一个「目录」章，正文 15 章完整保留
    expect(chapters.filter((c) => c.title === "目录")).toHaveLength(1);
    expect(chapters.filter((c) => /^第 \d+ 章/.test(c.title))).toHaveLength(15);
    expect(report.preface).toBe(false);
  });

  it("巨章兜底：单章超过阈值按换行边界等分并加序号", () => {
    const big = `第1章 巨章\n${"段落内容。".repeat(4000)}`; // ≈2万字
    const { chapters, report } = recognizeChapters(big);
    expect(chapters.length).toBeGreaterThan(1);
    expect(report.oversizeSplits).toBeGreaterThan(0);
    expect(chapters[0]!.title).toContain("(1)");
    expect(chapters.every((c) => c.content.length <= 12_000)).toBe(true);
  });

  it("整篇无换行：退回无标题字数切分", () => {
    const text = "这是一个没有换行的超长故事。".repeat(3000);
    const { chapters, report } = recognizeChapters(text);
    expect(chapters.length).toBeGreaterThan(1);
    expect(report.ruleName).toBe("无标题字数切分");
  });

  it("CRLF 输入与 LF 等价", () => {
    const lf = Array.from({ length: 10 }, (_, i) => `第${i + 1} 章 试炼\n\n正文。`).join("\n");
    const crlf = lf.replace(/\n/g, "\r\n");
    const a = recognizeChapters(lf);
    const b = recognizeChapters(crlf);
    expect(b.chapters.length).toBe(a.chapters.length);
  });
});
