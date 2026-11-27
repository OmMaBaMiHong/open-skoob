import { beforeEach, expect, it } from "vitest";
import { runSummaryOutline } from "../creation-loop/summary-outline.js";
import { __resetBookPersistence } from "../state/book-persistence.js";

beforeEach(() => __resetBookPersistence());

it("keeps an explicit outline length while retaining summary and volume planning scope", async () => {
  let prompt = "";
  await runSummaryOutline({
    request: { input: { bookId: "outline-length", language: "zh", inspiration: "作者明确要求总纲2万字。", targetChapters: 2000 }, signal: new AbortController().signal },
    model: "fixture", commonText: "作者明确要求总纲2万字。", skillMarkdown: "构思故事。",
    worldview: { storyFrame: "世界", bookRules: "规则" }, titleSynopsis: { title: "故事", synopsis: "简介" } as never,
    generate: async (_key, _label, text, schema) => {
      prompt = text;
      return { output: schema.parse({ storyOverview: "总纲", bigCycles: [{ title: "第一卷", goal: "解决冲突" }], pendingHooks: [], entities: [] }), usage: { tokens: 0, costUsd: 0 } };
    },
    characters: async () => { throw new Error("fixture has no entities"); },
  });
  expect(prompt).toContain("作者明确要求总纲2万字。");
  expect(prompt).toContain("作者明确提出的总纲篇幅优先");
  expect(prompt).toContain("约2万字");
  expect(prompt).not.toContain("未指定篇幅时，每卷默认一句至几句话概述");
  expect(prompt).toContain("当前只生成小说总纲");
  expect(prompt).toContain("不生成章节名称、逐章摘要");
  expect(prompt).not.toContain("固定字数、状态台账等旧要求不适用于本阶段");
  expect(prompt).not.toContain("不要求固定卷数、每轮10–15章或2–3万字");
});
