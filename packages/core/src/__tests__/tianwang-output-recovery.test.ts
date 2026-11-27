import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { AgentContext } from "../agents/base.js";
import { TianwangDeconstructionAgent } from "../tianwang/deconstructor.js";
import { renderDeconstructionPrompt } from "../tianwang/deconstruction-skills.js";
const mocks = vi.hoisted(() => ({ chat: vi.fn() }));
vi.mock("../llm/provider.js", () => ({ chatCompletion: mocks.chat }));
vi.mock("../creation-loop/prompt-library.js", () => ({ resolveStepPrompt: async () => null }));
const reply = (value: unknown, finishReason = "stop") => ({ content: JSON.stringify(value), finishReason, usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 } });
const store = () => { const saved = new Map<string, unknown>(); return { saved, read: async (key: string) => saved.get(key), write: async (key: string, value: unknown) => { saved.set(key, value); } }; };
const agent = (checkpoint = store(), maxTokens = 2000) => new TianwangDeconstructionAgent({ client: { defaults: { maxTokens } }, model: "chosen-model" } as AgentContext, {}, checkpoint);
const input = (texts: string[]) => ({ source: { sourceBookId: "book" }, chapters: texts.map((text, index) => ({ chapter: { id: `chapter-${index + 1}`, chapterNumber: index + 1 }, evidence: [{ text }], evidenceNodes: [{ id: `chapter-${index + 1}` }] })) }) as never;
beforeEach(() => { mocks.chat.mockReset(); });
describe("all-stage output recovery", () => {
  it("reuses a successful guided cycle under its original business checkpoint key", async () => {
    const checkpoint = store(), request = { chapters: [{ number: 1, summary: "完整事实" }], boundaryReason: "阶段收束" };
    mocks.chat.mockResolvedValue(reply({ title: "循环", summary: "完整故事", goal: "找出真相" }));
    const guided = await agent(checkpoint).summarizeCycle({ ...request, executionGuidance: "补齐正式JSON，不改来源" });
    expect(JSON.parse(mocks.chat.mock.calls[0]![2][1].content).executionGuidance).toBe("补齐正式JSON，不改来源");
    mocks.chat.mockClear();
    expect((await agent(checkpoint).summarizeCycle(request)).value).toEqual(guided.value);
    expect(mocks.chat).not.toHaveBeenCalled();
  });
  it("promotes a successful format repair to the original business key before resuming", async () => {
    const checkpoint = store(), request = { chapters: [{ number: 1, summary: "完整事实" }], boundaryReason: "收束" };
    mocks.chat.mockResolvedValueOnce({ content: '{"title":', finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
      .mockResolvedValue(reply({ title: "循环", summary: "完整故事", goal: "解谜" }));
    const repaired = await agent(checkpoint).summarizeCycle({ ...request, executionGuidance: "补齐正式JSON" });
    expect(mocks.chat).toHaveBeenCalledTimes(2);
    mocks.chat.mockClear();
    expect((await agent(checkpoint).summarizeCycle(request)).value).toEqual(repaired.value);
    expect(mocks.chat).not.toHaveBeenCalled();
  });
  it("repairs only the foreign-evidence chapter and reuses the corrected checkpoint after restart", async () => {
    const checkpoint = store();
    mocks.chat.mockImplementation(async (_c, _m, messages) => {
      const data = JSON.parse(messages[1].content);
      return reply({ cards: data.chapters.map((entry: any) => ({ chapterNodeId: entry.chapter.id,
        summary: entry.evidence[0].text,
        evidenceNodeIds: [data.chapters.length > 1 && entry.chapter.id === "chapter-1" ? "chapter-2" : entry.chapter.id],
      })) });
    });
    const request = input(["完整甲", "完整乙"]);
    const result = await agent(checkpoint).analyzeChapterBatch(request);
    expect((result.value as any[]).map(card => card.evidenceNodeIds)).toEqual([["chapter-1"], ["chapter-2"]]);
    expect(mocks.chat).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mocks.chat.mock.calls[1]![2][1].content).chapters.map((entry: any) => entry.chapter.id)).toEqual(["chapter-1"]);
    expect(checkpoint.saved.size).toBe(2);
    mocks.chat.mockClear();
    expect((await agent(checkpoint).analyzeChapterBatch(request)).value).toEqual(result.value);
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it("preserves good cards but never rewrites another chapter's evidence into a valid reference", async () => {
    mocks.chat.mockImplementation(async (_c, _m, messages) => {
      const data = JSON.parse(messages[1].content);
      return reply({ cards: data.chapters.map((entry: any) => ({ chapterNodeId: entry.chapter.id,
        summary: entry.evidence[0].text, evidenceNodeIds: ["chapter-2"],
      })) });
    });
    const result = await agent().analyzeChapterBatch(input(["完整甲", "完整乙"]));
    expect((result.value as any[]).map(card => card.chapterNodeId)).toEqual(["chapter-2"]);
    expect(mocks.chat).toHaveBeenCalledTimes(2);
    await expect(agent().analyzeChapterBatch(input(["完整甲"]))).rejects.toThrow(/未过校验/);
  });

  it("retries an invalid repair checkpoint without repeating the already good chapter", async () => {
    const checkpoint = store();
    mocks.chat.mockImplementationOnce(async () => reply({ cards: [
      { chapterNodeId: "chapter-1", summary: "甲", evidenceNodeIds: ["chapter-2"] },
      { chapterNodeId: "chapter-2", summary: "乙", evidenceNodeIds: ["chapter-2"] },
    ] })).mockResolvedValueOnce(reply({ cards: [{ chapterNodeId: "chapter-1", summary: "甲", evidenceNodeIds: ["chapter-2"] }] }))
      .mockResolvedValueOnce(reply({ cards: [{ chapterNodeId: "chapter-1", summary: "甲", evidenceNodeIds: ["chapter-1"] }] }));
    const request = input(["甲", "乙"]);
    expect((await agent(checkpoint).analyzeChapterBatch(request)).value).toHaveLength(1);
    expect((await agent(checkpoint).analyzeChapterBatch(request)).value).toHaveLength(2);
    expect(mocks.chat).toHaveBeenCalledTimes(3);
    expect(JSON.parse(mocks.chat.mock.calls[2]![2][1].content).chapters.map((entry: any) => entry.chapter.id)).toEqual(["chapter-1"]);
  });

  it("does not reuse an incomplete repair as a completed checkpoint", async () => {
    const checkpoint = store();
    const card = (id: string) => ({ chapterNodeId: id, summary: id, evidenceNodeIds: [id] });
    mocks.chat.mockResolvedValueOnce(reply({ cards: [card("chapter-3")] }))
      .mockResolvedValueOnce(reply({ cards: [card("chapter-1")] }))
      .mockResolvedValueOnce(reply({ cards: [card("chapter-1"), card("chapter-2")] }));
    const request = input(["甲", "乙", "丙"]);
    expect((await agent(checkpoint).analyzeChapterBatch(request)).value).toHaveLength(2);
    expect((await agent(checkpoint).analyzeChapterBatch(request)).value).toHaveLength(3);
    expect(mocks.chat).toHaveBeenCalledTimes(3);
  });

  it("isolates duplicate chapter cards before materialization and repairs only that chapter", async () => {
    const card = (id: string) => ({ chapterNodeId: id, summary: id, evidenceNodeIds: [id] });
    mocks.chat.mockResolvedValueOnce(reply({ cards: [card("chapter-1"), card("chapter-1"), card("chapter-2")] }))
      .mockResolvedValueOnce(reply({ cards: [card("chapter-1")] }));
    expect((await agent().analyzeChapterBatch(input(["甲", "乙"]))).value).toHaveLength(2);
    expect(mocks.chat).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mocks.chat.mock.calls[1]![2][1].content).chapters.map((entry: any) => entry.chapter.id)).toEqual(["chapter-1"]);
  });

  it("splits output-limited chapter batches and caches successful responses across restart", async () => {
    const checkpoint = store();
    mocks.chat.mockImplementation(async (_c, _m, messages) => {
      const data = JSON.parse(messages[1].content);
      if (data.chapters.length > 1) return reply({ cards: [] }, "length");
      return reply({ cards: data.chapters.map((entry: any) => ({ chapterNodeId: entry.chapter.id, summary: entry.evidence[0].text, evidenceNodeIds: [entry.chapter.id] })) });
    });
    expect((await agent(checkpoint).analyzeChapterBatch(input(["完整甲", "完整乙"]))).value).toHaveLength(2);
    expect(mocks.chat).toHaveBeenCalledTimes(3);
    mocks.chat.mockClear();
    expect((await agent(checkpoint).analyzeChapterBatch(input(["完整甲", "完整乙"]))).value).toHaveLength(2);
    // The previously truncated parent is retried; successful children make no model calls.
    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect([...checkpoint.saved.values()].some((value: any) => value.finishReason === "length")).toBe(true);
  });
  it("covers the entire long chapter and retains every fragment asset", async () => {
    const seen: string[] = [];
    mocks.chat.mockImplementation(async (_c, _m, messages) => {
      const data = JSON.parse(messages[1].content); const entry = data.chapters[0]; const text = entry.evidence[0].text;
      if (text.length > 700) return reply({}, "length");
      seen.push(text);
      return reply({ cards: [{ chapterNodeId: entry.chapter.id, summary: text, evidenceNodeIds: [entry.chapter.id], setting: { source: text } }] });
    });
    const text = "甲".repeat(700) + "后期新设定" + "乙".repeat(700);
    const result = (await agent().analyzeChapterBatch(input([text]))).value as any[];
    expect(seen.join("")).toBe(text);
    const leaves = (card: any): any[] => card.fragments ? card.fragments.flatMap(leaves) : [card];
    expect(leaves(result[0])).toHaveLength(seen.length);
    expect(result[0].summary.replaceAll("\n", "")).toBe(text);
  });
  it("does not split or silently replace the model on upstream failure", async () => {
    mocks.chat.mockRejectedValue(new Error("503 Service unavailable"));
    await expect(agent().analyzeChapterBatch(input(["甲", "乙"]))).rejects.toThrow("503");
    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(mocks.chat.mock.calls[0][1]).toBe("chosen-model");
  });
  it.each([
    ["summarizeCycle", { title: "循环", summary: "完整事实".repeat(5000), goal: "完整目标", nextHook: "后续悬念" }],
    ["summarizeVolume", { title: "卷纲", goal: "完整目标".repeat(5000), volume: { name: "京城" } }],
    ["worldviewSummary", { storyFrame: "完整世界观".repeat(5000) }],
    ["realmLadder", { ladders: [{ name: "完整阶梯", levels: ["第一境", "第二境"] }] }],
  ] as const)("preserves the complete %s response without adding an output cap", async (method, output) => {
    mocks.chat.mockResolvedValue(reply(output));
    expect((await agent()[method]({ observations: "原文" })).value).toMatchObject(output);
    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(mocks.chat.mock.calls[0]![3]).not.toHaveProperty("maxTokens");
    expect(mocks.chat.mock.calls[0]![2][0].content).not.toMatch(/每个字段最多两句话|本次\*\*只\*\*返回/);
  });

  it("reports actual truncation without shrinking fields or splitting source material", async () => {
    const original = { observations: ('"\\'.repeat(2400)) + "末尾新设定" };
    mocks.chat.mockResolvedValue(reply({}, "length"));
    await expect(agent().summarizeCycle(original)).rejects.toThrow("output token limit");
    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mocks.chat.mock.calls[0]![2][1].content)).toEqual(original);
  });

  it("accepts and reuses a complete schema-valid response even when finishReason is length", async () => {
    const checkpoint = store();
    const request = { observations: "已有事实" };
    const output = { title: "完整循环", summary: "完整事实", goal: "完整目标" };
    mocks.chat.mockResolvedValue(reply(output, "length"));
    expect((await agent(checkpoint).summarizeCycle(request)).value).toMatchObject(output);
    expect([...checkpoint.saved.values()]).toContainEqual(expect.objectContaining({ finishReason: "length" }));
    mocks.chat.mockClear();
    expect((await agent(checkpoint).summarizeCycle(request)).value).toMatchObject(output);
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it("repairs summary JSON without reducing its requested fields", async () => {
    const output = { title: "循环", summary: "完整事实", goal: "完整目标", nextHook: "后续悬念" };
    mocks.chat.mockResolvedValueOnce({ ...reply({}), content: "not JSON" }).mockResolvedValueOnce(reply(output));
    expect((await agent().summarizeCycle({ observations: "原文" })).value).toMatchObject(output);
    expect(mocks.chat).toHaveBeenCalledTimes(2);
    for (const call of mocks.chat.mock.calls) {
      expect(call[3]).not.toHaveProperty("maxTokens");
      expect(call[2][0].content).not.toMatch(/每个字段最多两句话|本次\*\*只\*\*返回/);
    }
  });

  it("does not send a task output cap for reverse outline", async () => {
    mocks.chat.mockResolvedValue(reply({ conclusions: [] }));
    await agent().buildReverseOutline({} as never);
    expect(mocks.chat.mock.calls[0]![3]).not.toHaveProperty("maxTokens");
  });

  it("does not infer a chapter-card output cap from the number of chapters", async () => {
    mocks.chat.mockResolvedValue(reply({ cards: [{ chapterNodeId: "chapter-1", summary: "完整正文", evidenceNodeIds: ["chapter-1"] }] }));
    await agent().analyzeChapterBatch(input(["完整正文"]));
    expect(mocks.chat.mock.calls[0]![3]).not.toHaveProperty("maxTokens");
  });

  it("reuses a legacy reverse-outline checkpoint after removing its task cap", async () => {
    const checkpoint = store();
    const request = {} as never;
    const output = { conclusions: [] };
    const legacyKey = createHash("sha256").update(JSON.stringify(["open-assets-complete-v1", "chosen-model", "reverse outline", renderDeconstructionPrompt("reverse-outline"), request, 12_000])).digest("hex");
    checkpoint.saved.set(legacyKey, { content: JSON.stringify(output), finishReason: "stop" });
    expect((await agent(checkpoint, 16_000).buildReverseOutline(request)).value).toEqual([]);
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it.each(["stop", "length"])("reuses a complete legacy summary checkpoint with %s finishReason after the output cap is removed", async (finishReason) => {
    const checkpoint = store();
    const request = { observations: "已有事实" };
    const output = { title: "旧循环", summary: "已完成的事实", goal: "已有目标" };
    const legacyKey = createHash("sha256").update(JSON.stringify([
      "open-assets-complete-v1", "chosen-model", "cycle summary", renderDeconstructionPrompt("cycle"), request, 6500,
    ])).digest("hex");
    checkpoint.saved.set(legacyKey, { content: JSON.stringify(output), finishReason, stage: "cycle summary" });
    expect((await agent(checkpoint, 16_000).summarizeCycle(request)).value).toMatchObject(output);
    expect(mocks.chat).not.toHaveBeenCalled();
    checkpoint.saved.delete(legacyKey);
    expect((await agent(checkpoint, 32_000).summarizeCycle(request)).value).toMatchObject(output);
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it.each(["length", "invalid"])("does not reuse a %s legacy summary checkpoint", async (failure) => {
    const checkpoint = store();
    const request = { observations: "已有事实" };
    const output = { title: "完整循环", summary: "已完成的事实" };
    const legacyKey = createHash("sha256").update(JSON.stringify([
      "open-assets-complete-v1", "chosen-model", "cycle summary", renderDeconstructionPrompt("cycle"), request, 6500,
    ])).digest("hex");
    checkpoint.saved.set(legacyKey, { content: failure === "invalid" ? "not JSON" : '{"title":"完整循环","summary":', finishReason: failure === "length" ? "length" : "stop" });
    mocks.chat.mockResolvedValue(reply(output));
    expect((await agent(checkpoint, 16_000).summarizeCycle(request)).value).toMatchObject(output);
    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(mocks.chat.mock.calls[0]![3]).not.toHaveProperty("maxTokens");
  });
  it("does not regenerate a saved result after failed checkpoint promotion", async () => {
    const checkpoint = store();
    const request = { observations: "已有事实" };
    const legacyKey = createHash("sha256").update(JSON.stringify([
      "open-assets-complete-v1", "chosen-model", "cycle summary", renderDeconstructionPrompt("cycle"), request, 6500,
    ])).digest("hex");
    const output = { title: "循环", summary: "已保存的事实" };
    checkpoint.saved.set(legacyKey, { content: JSON.stringify(output), finishReason: "stop" });
    const broken = { ...checkpoint, write: async () => { throw new Error("checkpoint promotion failed"); } };
    mocks.chat.mockRejectedValue(new Error("must not regenerate"));
    await expect(agent(broken, 16_000).summarizeCycle(request)).resolves.toMatchObject({ value: output });
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it("preserves a new result's first checkpoint write failure as a storage error", async () => {
    const checkpoint = store();
    const broken = { ...checkpoint, write: async () => { throw new Error("checkpoint write failed"); } };
    mocks.chat.mockResolvedValue(reply({ title: "循环", summary: "新生成的事实" }));
    await expect(agent(broken).summarizeCycle({ observations: "原文" })).rejects.toThrow("checkpoint write failed");
    expect(mocks.chat).toHaveBeenCalledTimes(1);
  });
  it("does not salvage an inner array from a truncated root object", async () => {
    mocks.chat.mockResolvedValue({ content: '{"conclusions": [{"id":"x","type":"新类型","title":"x","summary":"x","evidenceNodeIds":["chapter-1"]}]', finishReason: "stop" });
    await expect(agent().buildReverseOutline({} as never)).rejects.toThrow("not valid JSON");
    expect(mocks.chat).toHaveBeenCalledTimes(2);
  });
});
