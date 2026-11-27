import { describe, it, expect } from "vitest";
import {
  buildLengthSpec,
  chooseNormalizeMode,
  countChapterLength,
  defaultChapterLength,
  isOutsideHardRange,
  isOutsideSoftRange,
  splitChapterAgentCards,
} from "../utils/length-metrics.js";

describe("length metrics", () => {
  it("keeps chapter changes out of prose and length while preserving entity cards", () => {
    const prose = "# 第四章\n" + "正文。".repeat(500);
    const card = '<AGENTS_JSON>{"name":"新角色"}</AGENTS_JSON>';
    const changes = '<CHAPTER_CHANGES_JSON>{"chapterSummary":"档案变化"}</CHAPTER_CHANGES_JSON>';
    expect(splitChapterAgentCards(prose + card + changes)).toEqual({ prose, agentCards: [card] });
    expect(countChapterLength(prose + card + changes, "zh_chars")).toBe(1500);
  });

  it("does not expose an unfinished chapter changes block as literary prose", () => {
    const prose = "正文已接收。\n";
    expect(splitChapterAgentCards(prose + '<CHAPTER_CHANGES_JSON>{"chapterSummary":')).toEqual({ prose, agentCards: [] });
    expect(countChapterLength(prose + '<CHAPTER_CHANGES_JSON>{"chapterSummary":', "zh_chars")).toBe(6);
  });
  it("excludes entity cards from the chapter's literary length", () => {
    const prose = "# 第二章\n" + "正文。".repeat(1000);
    const cards = `<AGENTS_JSON>${JSON.stringify({ name: "新角色", notes: "档案".repeat(1000) })}</AGENTS_JSON>`;
    expect(countChapterLength(prose + cards, "zh_chars")).toBe(3000);
  });
  it("counts Chinese chapter length using zh_chars", () => {
    expect(countChapterLength("他抬头看天。", "zh_chars")).toBe(6);
  });

  it("counts English chapter length using en_words", () => {
    expect(countChapterLength("He looked at the sky.", "en_words")).toBe(5);
  });

  it("defaults chapter length to the language-native unit", () => {
    expect(defaultChapterLength("zh")).toBe(2000);
    expect(defaultChapterLength("en")).toBe(2000);
    expect(defaultChapterLength()).toBe(2000);
  });

  it("counts prose only for markdown-shaped Chinese chapters", () => {
    const markdownChapter = [
      "---",
      "title: 第1章 归来",
      "---",
      "",
      "# 第1章 归来",
      "",
      "陈风抬头看天。",
    ].join("\n");

    expect(countChapterLength(markdownChapter, "zh_chars")).toBe("陈风抬头看天。".length);
  });

  it("builds a conservative length spec for Chinese chapters", () => {
    const spec = buildLengthSpec(2200, "zh");

    expect(spec).toEqual({
      target: 2200,
      softMin: 1900,
      softMax: 2500,
      hardMin: 1600,
      hardMax: 2800,
      countingMode: "zh_chars",
      normalizeMode: "none",
    });
  });

  it("builds a conservative length spec for English chapters", () => {
    const spec = buildLengthSpec(2200, "en");

    expect(spec.countingMode).toBe("en_words");
    expect(spec.softMin).toBe(1900);
    expect(spec.softMax).toBe(2500);
    expect(spec.hardMin).toBe(1600);
    expect(spec.hardMax).toBe(2800);
  });

  it("scales the conservative bands for smaller targets", () => {
    const spec = buildLengthSpec(220, "zh");

    expect(spec.softMin).toBe(190);
    expect(spec.softMax).toBe(250);
    expect(spec.hardMin).toBe(160);
    expect(spec.hardMax).toBe(280);
  });

  it("detects soft and hard range drift", () => {
    const spec = buildLengthSpec(2200, "zh");

    expect(isOutsideSoftRange(1800, spec)).toBe(true);
    expect(isOutsideSoftRange(2200, spec)).toBe(false);
    expect(isOutsideHardRange(1500, spec)).toBe(true);
    expect(isOutsideHardRange(2200, spec)).toBe(false);
  });

  it("chooses normalization direction from the measured length", () => {
    const spec = buildLengthSpec(2200, "zh");

    expect(chooseNormalizeMode(1800, spec)).toBe("expand");
    expect(chooseNormalizeMode(2200, spec)).toBe("none");
    expect(chooseNormalizeMode(2600, spec)).toBe("compress");
  });
});
