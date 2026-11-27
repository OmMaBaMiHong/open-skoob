import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentContext } from "../agents/base.js";
import { OpeningProfileSchema, TianwangChapterCardDraftSchema, TianwangDeconstructionAgent } from "../tianwang/deconstructor.js";

const mocks = vi.hoisted(() => ({ chat: vi.fn() }));
vi.mock("../llm/provider.js", () => ({ chatCompletion: mocks.chat }));
vi.mock("../creation-loop/prompt-library.js", () => ({ resolveStepPrompt: async () => null }));
const profile = { genre: "xianxia", firstHook: { type: "设定钩子", chapter: 1, text: "三代修仙的秘密" },
  style: { perspective: "第三人称", narrativeDistance: "近", proseRhythm: "快", dialogueDensity: "低" } };
const input = { source: { sourceBookId: "test", sourceSha256: "revision-one" }, chapters: [1, 2, 3].map(n => ({
  chapter: { id: `chapter-${n}`, chapterNumber: n }, evidence: [{ text: `第${n}章原文` }],
})) } as never;
const agent = () => new TianwangDeconstructionAgent({ client: { defaults: { maxTokens: 12000 } }, model: "test" } as AgentContext);
const reply = (value: unknown) => ({ content: JSON.stringify(value), usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 } });
function store() {
  const saved = new Map<string, unknown>();
  return { saved, read: async (key: string) => saved.get(key), write: async (key: string, value: unknown) => { saved.set(key, JSON.parse(JSON.stringify(value))); } };
}
beforeEach(() => { mocks.chat.mockReset(); });
describe("opening recovery", () => {
  it("retains a new genre without forcing a standard class", () => {
    expect(OpeningProfileSchema.parse({ ...profile, genre: "赛博修仙悬疑" }))
      .toMatchObject({ genre: "赛博修仙悬疑" });
  });
  it("preserves meaningful hook labels beyond the old enum", () => {
    expect(OpeningProfileSchema.parse(profile).firstHook?.type).toBe("设定钩子");
  });
  it("also preserves new hooks in chapter cards rather than converting them to 无", () => {
    expect(TianwangChapterCardDraftSchema.shape.hookType.parse("设定钩子")).toBe("设定钩子");
    expect(TianwangChapterCardDraftSchema.shape.hookType.parse("设定悬念钩子")).toBe("设定悬念钩子");
  });
  it("preserves a specific setting label even when broad-category normalization recognizes it", () => {
    expect(TianwangChapterCardDraftSchema.shape.appearances.parse([{ name: "血契", type: "功法" }])[0])
      .toMatchObject({ type: "功法" });
  });
  it("retains new setting labels alongside their broad storage category", () => {
    expect(TianwangChapterCardDraftSchema.shape.appearances.parse([{ name: "祖辈算力池", type: "家族算力设定" }]))
      .toEqual([{ name: "祖辈算力池", type: "家族算力设定", typeLabel: "", firstAppearance: false }]);
  });
  it.each([undefined, null, ""]) ("retains missing hook classification as unknown: %s", type => {
    expect(OpeningProfileSchema.parse({ ...profile, firstHook: { ...profile.firstHook, type } }).firstHook)
      .toEqual({ ...profile.firstHook, type: "" });
  });
  it("persists each chapter before the next call and resumes a failed merge in a new agent", async () => {
    const checkpoint = store();
    mocks.chat.mockImplementation(async (_c, _m, messages) => {
      const data = JSON.parse(messages[1].content);
      if (data.chapter) {
        expect(checkpoint.saved.size).toBe(data.chapter.chapterNumber - 1);
        return reply({ notes: `观察${data.chapter.chapterNumber}` });
      }
      throw new Error("upstream offline");
    });
    await expect(agent().analyzeOpening(input, checkpoint)).rejects.toThrow("upstream offline");
    expect(checkpoint.saved.size).toBe(3);
    mocks.chat.mockReset().mockResolvedValue(reply(profile));
    expect((await agent().analyzeOpening(input, checkpoint)).value).toMatchObject(profile);
    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mocks.chat.mock.calls[0]![2][1].content).drafts).toHaveLength(3);
    mocks.chat.mockClear();
    await agent().analyzeOpening(input, checkpoint);
    expect(mocks.chat).not.toHaveBeenCalled();
  });
  it("retries an empty response once using the selected model defaults and preserves completed chapters", async () => {
    mocks.chat.mockResolvedValueOnce(reply({ notes: "第一章观察" }))
      .mockRejectedValueOnce(new Error("LLM returned empty response from stream (usage=1195+2000)"))
      .mockResolvedValueOnce(reply({ notes: "第二章观察" }))
      .mockResolvedValueOnce(reply({ notes: "第三章观察" }))
      .mockResolvedValueOnce(reply(profile));
    await agent().analyzeOpening(input, store());
    expect(mocks.chat).toHaveBeenCalledTimes(5);
    expect(mocks.chat.mock.calls[2]![3]).not.toHaveProperty("maxTokens");
    expect(mocks.chat.mock.calls[2]![2]).toEqual(mocks.chat.mock.calls[1]![2]);
  });
  it("retries malformed opening output with an explicit JSON instruction and preserves prior chapters", async () => {
    mocks.chat.mockResolvedValueOnce(reply({ notes: "第一章" }))
      .mockResolvedValueOnce(reply({ notes: "第二章" }))
      .mockResolvedValueOnce(reply({ notes: "第三章" }))
      .mockResolvedValueOnce({ content: "User Safety: safe" })
      .mockResolvedValueOnce(reply(profile));
    const checkpoint = store();
    expect((await agent().analyzeOpening(input, checkpoint)).value).toMatchObject(profile);
    expect(mocks.chat).toHaveBeenCalledTimes(5);
    expect(mocks.chat.mock.calls[4]![2][0].content).toContain("JSON");
    mocks.chat.mockClear();
    await agent().analyzeOpening(input, checkpoint);
    expect(mocks.chat).not.toHaveBeenCalled();
  });
  it("does not reuse observations after the source changes", async () => {
    const checkpoint = store();
    mocks.chat.mockImplementation(async (_c, _m, messages) => reply(JSON.parse(messages[1].content).chapter ? { notes: "观察" } : profile));
    await agent().analyzeOpening(input, checkpoint);
    mocks.chat.mockClear();
    const changed = structuredClone(input) as any;
    changed.source.sourceSha256 = "revision-two";
    await agent().analyzeOpening(changed, checkpoint);
    expect(mocks.chat).toHaveBeenCalledTimes(4);
  });
  it("allows absent literary fields; completion is tracked independently", () => {
    expect(OpeningProfileSchema.safeParse({}).success).toBe(true);
  });
  it("accepts an explicitly empty event list without inventing events or weakening required summaries", () => {
    expect(TianwangChapterCardDraftSchema.shape.events.parse([])).toEqual([]);
    expect(TianwangChapterCardDraftSchema.shape.summary.safeParse("").success).toBe(false);
    expect(TianwangChapterCardDraftSchema.shape.events.safeParse(undefined).success).toBe(true);
  });
  it("splits a long chapter without dropping text and resumes only unfinished fragments", async () => {
    const checkpoint = store();
    const long = structuredClone(input) as any;
    long.chapters = [long.chapters[0]];
    const original = "原文🙂".repeat(4500);
    long.chapters[0].evidence = [{ text: original }];
    const texts: string[] = [];
    let firstRun = true;
    mocks.chat.mockImplementation(async (_c, _m, messages) => {
      const data = JSON.parse(messages[1].content);
      if (!data.chapter) return reply(profile);
      if (firstRun && texts.length === 1) throw new Error("upstream offline");
      texts.push(data.chapter.text);
      expect(data.chapter.text.length).toBeLessThanOrEqual(6000);
      return reply({ notes: "该片段的观察" });
    });
    await expect(agent().analyzeOpening(long, checkpoint)).rejects.toThrow("upstream offline");
    firstRun = false;
    await agent().analyzeOpening(long, checkpoint);
    expect(texts.join("")).toBe(original);
    expect(texts.length).toBeGreaterThan(1);
  });
  it("merges every opening observation and preserves each fragment checkpoint", async () => {
    const long = structuredClone(input) as any;
    long.chapters[0].evidence = [{ text: "长章原文".repeat(18_000) }];
    const checkpoint = store();
    const observations: string[] = [];
    let merged: Array<{ notes: string }> = [];
    let merges = 0;
    mocks.chat.mockImplementation(async (_c, _m, messages) => {
      const data = JSON.parse(messages[1].content);
      if (data.chapter) {
        const notes = `片段${observations.length + 1}：${"观察内容".repeat(400)}`;
        observations.push(notes);
        return reply({ notes });
      }
      expect(data.observations).toBeUndefined();
      merges++;
      merged = data.drafts;
      return reply(profile);
    });
    expect((await agent().analyzeOpening(long, checkpoint)).value).toMatchObject(profile);
    expect(merges).toBe(1);
    expect(merged.length).toBeGreaterThan(0);
    expect(merged.map(draft => draft.notes)).toEqual(observations);
    expect([...checkpoint.saved.values()].filter((value: any) => value.notes).map((value: any) => value.notes))
      .toEqual(observations);
  });
  it("stops after one truncated-merge retry and resumes without repeating completed observations", async () => {
    const checkpoint = store();
    mocks.chat.mockImplementation(async (_c, _m, messages) => {
      const data = JSON.parse(messages[1].content);
      if (data.chapter) return reply({ notes: "观察" });
      expect(data.requestedFields).toBeUndefined();
      return { ...reply(profile),content:'{"genre":',finishReason:"length" };
    });
    await expect(agent().analyzeOpening(input, checkpoint)).rejects.toThrow("output token limit");
    expect(mocks.chat).toHaveBeenCalledTimes(5);
    expect(checkpoint.saved.size).toBe(3);
    expect(mocks.chat.mock.calls[4]![3]).not.toHaveProperty("maxTokens");
    mocks.chat.mockReset().mockResolvedValue(reply(profile));
    expect((await agent().analyzeOpening(input, checkpoint)).value).toMatchObject(profile);
    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mocks.chat.mock.calls[0]![2][1].content).drafts).toHaveLength(3);
    mocks.chat.mockClear();
    await agent().analyzeOpening(input, checkpoint);
    expect(mocks.chat).not.toHaveBeenCalled();
  });
});
