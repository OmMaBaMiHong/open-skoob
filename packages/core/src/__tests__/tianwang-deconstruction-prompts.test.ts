import { beforeEach, describe, expect, it, vi } from "vitest";
import { TianwangDeconstructionAgent } from "../tianwang/deconstructor.js";
import type { AgentContext } from "../agents/base.js";
const mocks = vi.hoisted(() => ({ resolve: vi.fn(), chat: vi.fn() }));
vi.mock("../creation-loop/prompt-library.js", () => ({ resolveStepPrompt: mocks.resolve }));
vi.mock("../llm/provider.js", () => ({ chatCompletion: mocks.chat }));
const content = "## 职责\n路由选定的拆书职责\n## 规范\n只读原文\n## 输出\n返回 JSON";
const context = { bookId: "source-one", genre: "suspense", refs: [{ kind: "prompt-template-once", id: "selected" }] };
const agent = () => new TianwangDeconstructionAgent({ client: { defaults: { maxTokens: 12000 } }, model: "test" } as AgentContext, context);
beforeEach(() => { vi.clearAllMocks(); mocks.resolve.mockResolvedValue({ content, supplement: "执行智能体：检查证据\n表达风格：简洁", templateId: "selected", source: "manual" }); mocks.chat.mockRejectedValue(new Error("MODEL_REQUEST_CAPTURED")); });
describe("deconstruction routed model prompts", () => {
  it("retains scoped vocabulary decisions and explicit deferrals from the model response", async()=>{
    const decision={key:"meaning-1",raw:"缔盟",action:"merge",into:"ALLIED_WITH",scope:"global",reason:"表达同一盟约关系",nonEquivalentTo:["HEALS"]};
    const deferred={key:"meaning-2",raw:"照应",action:"defer",reason:"证据存在不同词义"};
    mocks.chat.mockResolvedValueOnce({content:JSON.stringify([decision,deferred]),usage:{}});
    const result=await agent().vocabularyCleanup({discovered:[]});
    expect(result.value).toEqual([decision,deferred]);
  });
  it("sends the awaited template and agent/style supplement in the actual system message", async () => {
    await expect(agent().analyzeOpening({ source: {}, chapters: [] } as never)).rejects.toThrow("MODEL_REQUEST_CAPTURED");
    expect(mocks.resolve).toHaveBeenCalledWith("deconstruction", "opening-merge", context);
    const messages = mocks.chat.mock.calls[0]![2];
    expect(messages[0].content).toContain("路由选定的拆书职责"); expect(messages[0].content).toContain("执行智能体：检查证据"); expect(messages[0].content).toContain("表达风格：简洁");
  });
  it("injects chapter-card contracts and never leaks placeholders to the model", async () => {
    mocks.resolve.mockResolvedValue({ content: content + "\n{{FIELD_DOCS}}\n{{EXAMPLE_JSON}}", supplement: "职责", templateId: "cards", source: "route" });
    await expect(agent().analyzeChapterBatch({ source: {}, chapters: [] } as never)).rejects.toThrow("MODEL_REQUEST_CAPTURED");
    const system = mocks.chat.mock.calls[0]![2][0].content;
    expect(system).toContain("chapterNodeId"); expect(system).not.toContain("{{");
  });
  it("rejects missing injections before making a model request", async () => {
    mocks.resolve.mockResolvedValue({ content: content + "\n{{MISSING}}", supplement: "", templateId: "bad", source: "manual" });
    await expect(agent().analyzeOpening({ source: {}, chapters: [] } as never)).rejects.toThrow("{{MISSING}}"); expect(mocks.chat).not.toHaveBeenCalled();
  });
  it("retains builtin structure validation and fallback", async () => {
    mocks.resolve.mockResolvedValue({ content: "invalid override", supplement: "执行职责仍保留", templateId: "bad", source: "manual" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try { await expect(agent().analyzeOpening({ source: {}, chapters: [] } as never)).rejects.toThrow("MODEL_REQUEST_CAPTURED");
      expect(warn).toHaveBeenCalled(); expect(mocks.chat.mock.calls[0]![2][0].content).not.toContain("invalid override");
      expect(mocks.chat.mock.calls[0]![2][0].content).toContain("执行职责仍保留");
    } finally { warn.mockRestore(); }
  });
  it("uses the opening profile genre for subsequent steps when source metadata has none", async () => {
    const subject = new TianwangDeconstructionAgent({ client: { defaults: { maxTokens: 12000 } }, model: "test" } as AgentContext, { bookId: "source-two", refs: [] });
    mocks.chat.mockResolvedValueOnce({ content: JSON.stringify({ genre: "suspense", subGenre: "密室", style: { perspective: "第三人称", narrativeDistance: "近", proseRhythm: "快", dialogueDensity: "高" } }), usage: {} });
    await subject.analyzeOpening({ source: {}, chapters: [] } as never);
    await expect(subject.scoreEmotion({})).rejects.toThrow("MODEL_REQUEST_CAPTURED");
    expect(mocks.resolve).toHaveBeenLastCalledWith("deconstruction", "emotion", expect.objectContaining({ bookId: "source-two", genre: "suspense 密室", refs: [] }));
  });
  it("opening runs per-chapter observations then a single merge, inputs stay bounded", async () => {
    const chapter = (n: number) => ({
      id: `ch-${n}`, kind: "chapter" as const, title: `第${n}章`, summary: "",
      chapterNumber: n, page: n, sourcePath: `book/ch${n}.txt`,
      startOffset: 0, endOffset: 100, contentSha256: `sha-${n}`,
    });
    const chapters = [1, 2, 3].map((n) => ({
      chapter: chapter(n),
      evidenceNodes: [chapter(n)],
      evidence: [{ nodeId: `ch-${n}`, sourcePath: `book/ch${n}.txt`, startOffset: 0, endOffset: 100, contentSha256: `sha-${n}`, text: `第${n}章正文`, reason: "t" }],
    }));
    mocks.chat.mockImplementation(async (_client: unknown, _model: string, messages: { content: string }[]) => {
      const system = messages[0]!.content as string;
      if (system.includes("开卷单章观察")) {
        return { content: JSON.stringify({ genre: "", notes: `第${chapters.length}章观察` }), usage: {} };
      }
      return { content: JSON.stringify({ genre: "suspense", style: { perspective: "第三人称", narrativeDistance: "近", proseRhythm: "快", dialogueDensity: "高" } }), usage: {} };
    });
    const subject = new TianwangDeconstructionAgent({ client: { defaults: { maxTokens: 12000 } }, model: "test" } as AgentContext, { bookId: "source-three", refs: [] });
    const result = await subject.analyzeOpening({
      source: { sourceBookId: "source-three" },
      chapters,
    } as never);
    // 三次单章观察 + 一次汇总；路由分别为 opening-chapter ×3 → opening-merge
    expect(mocks.chat).toHaveBeenCalledTimes(4);
    expect(mocks.resolve).toHaveBeenNthCalledWith(1, "deconstruction", "opening-chapter", expect.anything());
    expect(mocks.resolve).toHaveBeenNthCalledWith(3, "deconstruction", "opening-chapter", expect.anything());
    expect(mocks.resolve).toHaveBeenNthCalledWith(4, "deconstruction", "opening-merge", expect.anything());
    const calls = mocks.chat.mock.calls;
    // 单章调用只带自己的正文：第 1 次请求里没有第 2 章的内容
    expect((calls[0]![2][1].content as string)).toContain("第1章正文");
    expect((calls[0]![2][1].content as string)).not.toContain("第2章正文");
    expect((calls[2]![2][1].content as string)).toContain("第3章正文");
    // 汇总调用带三份草稿
    const mergeInput = JSON.parse(calls[3]![2][1].content as string);
    expect(mergeInput.drafts).toHaveLength(3);
    expect(mergeInput.drafts.map((d: { chapter: number }) => d.chapter)).toEqual([1, 2, 3]);
    expect(result.value).toMatchObject({ genre: "suspense" });
  });
});


it("retains every completed opening observation when their combined text exceeds the old input slice", async () => {
  const notes = ["第一章观察" + "甲".repeat(7000), "第二章观察" + "乙".repeat(7000)];
  let observed = 0;
  mocks.chat.mockImplementation(async (_client: unknown, _model: string, messages: { content: string }[]) => {
    const data = JSON.parse(messages[1]!.content);
    if (data.chapter) return { content: JSON.stringify({ notes: notes[observed++] }), usage: {} };
    return { content: JSON.stringify({ genre: "suspense" }), usage: {} };
  });
  await agent().analyzeOpening({ source: {}, chapters: [1, 2].map(chapterNumber => ({ chapter: { chapterNumber }, evidence: [{ text: `第${chapterNumber}章原文` }] })) } as never);
  const mergeInput = JSON.parse(mocks.chat.mock.calls.at(-1)![2][1].content);
  expect(mergeInput.drafts.map((draft: { notes: string }) => draft.notes)).toEqual(notes);
});
