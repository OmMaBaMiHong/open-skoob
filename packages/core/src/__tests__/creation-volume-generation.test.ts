import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreationCycleAgent } from "../agents/creation-cycle.js";
import { chatCompletion } from "../llm/provider.js";
import type { AgentContext } from "../agents/base.js";
import { __resetBookPersistence } from "../state/book-persistence.js";

vi.mock("../llm/provider.js", async original => ({ ...await original<typeof import("../llm/provider.js")>(), chatCompletion: vi.fn() }));
vi.mock("../creation-loop/skill-assembly.js", async original => ({ ...await original<typeof import("../creation-loop/skill-assembly.js")>(), getStepSkillProtocol: vi.fn().mockResolvedValue({ markdown: "只规划当前卷目录。" }) }));
vi.mock("../creation-loop/simulation-hooks-registry.js", async original => ({ ...await original<typeof import("../creation-loop/simulation-hooks-registry.js")>(), getSimulationHooks: () => ({ preVolumeSimulation: async () => "" }) }));

const structure = { smallCycles: [{ title: "破门", goal: "打开城门", chapterCount: 10 }, { title: "守城", goal: "保住旧街", chapterCount: 10 }] };
const directory = (start: number) => ({ chapters: Array.from({ length: 10 }, (_, i) => ({ chapter_num: start + i, title: `第${start + i}章`, summary: "主角解开封印后遭到追击，携同盟转入旧街。" })) });
const response = (output: unknown) => ({ content: JSON.stringify(output), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
function setup() {
  const request = {
    catalogMode: "full" as const,
    input: { bookId: "book", language: "zh", targetChapters: 40, chapterWordCount: 2000, strategy: "simulate" },
    signal: new AbortController().signal, requestId: "cycle-request", worldview: {}, titleSynopsis: {}, character: {}, tianyanContext: "", activeChapterNum: 21,
    // 已确认的大纲没有新版本标记，显式选择整书目录。
    outline: { volumeMap: "不应重复传入的两万字总纲", bigCycles: [
      { id: "B1", title: "起步", chapterRange: "1-20", goal: "起步" },
      { id: "B2", title: "古城", chapterRange: "21—40", goal: "入城", volume: { name: "古城" } },
    ] },
  };
  return { agent: new CreationCycleAgent({ model: "test", client: {}, projectRoot: "/tmp" } as AgentContext), request };
}
const batchStart: Record<string, number> = { "B1-S1": 1, "B1-S2": 11, "B2-S1": 21, "B2-S2": 31 };
function mockGeneration() {
  vi.mocked(chatCompletion).mockImplementation(async (_client, _model, _messages, options) => response(
    options?.requestId?.endsWith(":structure") ? structure : directory(batchStart[options?.requestId?.split(":").at(-1) ?? ""] ?? 21),
  ));
}
beforeEach(() => { __resetBookPersistence(); vi.mocked(chatCompletion).mockReset(); });

describe("current volume structured generation", () => {
  it("allows 17 and 16 chapter cycles and publishes each before proceeding", async () => {
    const { agent, request } = setup();
    const publish = vi.fn(async () => undefined);
    const chapters = (start: number, length: number) => ({ chapters: Array.from({ length }, (_, i) => ({ chapter_num: start + i, title: `章${start + i}`, summary: "因果摘要" })) });
    vi.mocked(chatCompletion).mockResolvedValueOnce(response({ smallCycles: [{ title: "起", goal: "起", chapterCount: 17 }, { title: "承", goal: "承", chapterCount: 16 }] }))
      .mockResolvedValueOnce(response(chapters(1, 17))).mockImplementationOnce(async () => {
        expect(publish).toHaveBeenCalledWith(expect.objectContaining({ chapters: expect.arrayContaining([expect.objectContaining({ chapter_num: 17 })]) }));
        return response(chapters(18, 16));
      });
    const result = await agent.generateCyclePlan({ ...request, activeChapterNum: 1, outline: { bigCycles: [{ id: "B1", title: "卷", goal: "目标", chapterRange: "1-33" }] }, onChapterPlan: publish } as never);
    expect(result.output.volumePlan?.cycles.map(c => c.chapters.length)).toEqual([17, 16]);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("preserves overflow chapters without moving an agreed 15 chapter cycle", async () => {
    const { agent, request } = setup();
    const chapters = (from: number, count: number) => ({ chapters: Array.from({ length: count }, (_, i) => ({ chapter_num: from + i, title: "章名", summary: "摘要" })) });
    vi.mocked(chatCompletion).mockResolvedValueOnce(response({ smallCycles: [{ title: "循环", goal: "目标", chapterCount: 15 }, { title: "收尾", goal: "收尾目标", chapterCount: 5 }] }))
      .mockResolvedValueOnce(response(chapters(1, 17))).mockResolvedValueOnce(response(chapters(16, 5)));
    const result = await agent.generateCyclePlan({ ...request, activeChapterNum: 1, outline: { bigCycles: [{ id: "B1", title: "卷", goal: "目标", chapterRange: "1-20" }] } });
    expect(result.output.volumePlan?.cycles.map(c => c.chapter_range)).toEqual(["1-15", "16-20"]);
    expect(result.output.chapters).toHaveLength(15);
    expect(result.output.unassignedChapters?.map(chapter => chapter.chapter_num)).toEqual([16, 17]);
    expect(result.output.volumePlan?.pendingChapters).toBeUndefined();
    expect(chatCompletion).toHaveBeenCalledTimes(3);
  });

  it("keeps shorter directory gaps pending and starts the next cycle at its agreed boundary", async () => {
    const { agent, request } = setup();
    const chapters = (from: number, count: number) => ({ chapters: Array.from({ length: count }, (_, i) => ({ chapter_num: from + i, title: "章名", summary: "摘要" })) });
    vi.mocked(chatCompletion).mockResolvedValueOnce(response({ smallCycles: [{ title: "循环", goal: "目标", chapterCount: 15 }, { title: "收尾", goal: "目标", chapterCount: 8 }] }))
      .mockResolvedValueOnce(response(chapters(1, 12))).mockResolvedValueOnce(response(chapters(13, 8)));
    const result = await agent.generateCyclePlan({ ...request, activeChapterNum: 1, outline: { bigCycles: [{ id: "B1", title: "卷", goal: "目标", chapterRange: "1-20" }] } });
    expect(result.output.volumePlan?.cycles.map(c => c.chapter_range)).toEqual(["1-15", "16-20"]);
    expect(result.output.pendingChapters).toEqual([13, 14, 15]);
    expect(result.output.volumePlan?.cycles[1].chapters.map(chapter => chapter.chapter_num)).toEqual([16, 17, 18, 19, 20]);
    expect(result.output.volumePlan?.cycles[1].unassignedChapters?.map(chapter => chapter.chapter_num)).toEqual([13, 14, 15]);
    expect(chatCompletion).toHaveBeenCalledTimes(3);
  });

  it("publishes the first 75 chapters before supplementing the unplanned tail in simulate mode", async () => {
    const { agent, request } = setup();
    const publish = vi.fn(async () => undefined);
    const initial = { smallCycles: Array.from({ length: 5 }, (_, i) => ({ title: `轮${i}`, goal: "目标", chapterCount: 15 })) };
    vi.mocked(chatCompletion).mockImplementation(async (_c, _m, messages, options) => {
      const key = options?.requestId?.split(":").slice(1).join(":") ?? "";
      if (key === "B1:structure") return response(initial);
      if (key === "B1:structure:76") {
        expect(publish).toHaveBeenCalledTimes(5);
        expect(messages[1].content).toContain("只补第76–90章");
        return response({ smallCycles: [{ title: "尾轮", goal: "收束", chapterCount: 15 }] });
      }
      const index = Number(key.match(/-S(\d+)/)?.[1] ?? 1);
      return response({ chapters: Array.from({ length: 15 }, (_, i) => ({ chapter_num: (index - 1) * 15 + i + 1, title: `章${i}`, summary: "摘要" })) });
    });
    const result = await agent.generateCyclePlan({ ...request, activeChapterNum: 1, outline: { bigCycles: [{ id: "B1", title: "卷", goal: "目标", chapterRange: "1-90" }] }, onChapterPlan: publish } as never);
    expect(result.output.volumePlan?.cycles.flatMap(c => c.chapters)).toHaveLength(90);
    expect(result.output.volumePlan?.pendingChapters).toBeUndefined();
    expect(chatCompletion).toHaveBeenCalledTimes(8);
    expect(vi.mocked(chatCompletion).mock.calls.filter(c => c[3]?.requestId?.endsWith("B1:structure"))).toHaveLength(1);
  });

  it("keeps partial directory entries and reuses them without automatically generating missing chapters", async () => {
    const { agent, request } = setup();
    const actual = { ...request, activeChapterNum: 1, outline: { bigCycles: [{ id: "B1", title: "卷", goal: "目标", chapterRange: "1-17" }] } };
    const publish = vi.fn(async () => undefined);
    const chapters = (start: number, count: number) => ({ chapters: Array.from({ length: count }, (_, i) => ({ chapter_num: start + i, title: `章${start + i}`, summary: "原摘要" })) });
    vi.mocked(chatCompletion).mockResolvedValueOnce(response({ smallCycles: [{ title: "循环", goal: "目标", chapterCount: 17 }] }))
      .mockResolvedValueOnce(response({ chapters: [...chapters(1, 12).chapters, ...chapters(17, 1).chapters] }));
    const first = await agent.generateCyclePlan({ ...actual, onChapterPlan: publish } as never);
    expect(first.output.pendingChapters).toEqual([13, 14, 15, 16]);
    expect(chatCompletion).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ chapters: expect.arrayContaining([expect.objectContaining({ chapter_num: 12 })]) }));
    vi.mocked(chatCompletion).mockReset();
    const result = await agent.generateCyclePlan({ ...actual, onChapterPlan: publish } as never);
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(result.output).toEqual(first.output);
    expect(result.output.chapters).toHaveLength(13);
    expect(result.output.chapters[0].summary).toBe("原摘要");
  });

  it("continues a truncated JSON suffix through the shared helper without changing the paid chapter prefix", async () => {
    const { agent, request } = setup();
    const complete = JSON.stringify({ chapters: Array.from({ length: 17 }, (_, i) => ({ chapter_num: i + 1, title: `章${i + 1}`, summary: "已付费摘要" })) });
    const split = complete.indexOf('"chapter_num":13');
    const prefix = complete.slice(0, split);
    vi.mocked(chatCompletion).mockResolvedValueOnce(response({ smallCycles: [{ title: "循环", goal: "目标", chapterCount: 17 }] }))
      .mockResolvedValueOnce({ ...response({}), content: prefix, finishReason: "length" })
      .mockImplementationOnce(async (_client, _model, messages, options) => {
        expect(messages).toContainEqual({ role: "assistant", content: prefix });
        expect(options?.responseFormat).toBeUndefined();
        return { ...response({}), content: complete.slice(split) };
      });
    const result = await agent.generateCyclePlan({ ...request, activeChapterNum: 1, outline: { bigCycles: [{ id: "B1", title: "卷", goal: "目标", chapterRange: "1-17" }] } });
    expect(result.output.chapters).toHaveLength(17);
    expect(result.output.chapters.every(chapter => chapter.summary === "已付费摘要")).toBe(true);
    expect(chatCompletion).toHaveBeenCalledTimes(3);
    expect(result.usage.tokens).toBe(6);
  });
  it("keeps full archives but does not send a rendered field twice", async () => {
    mockGeneration();
    const {agent,request}=setup();
    const bio="唯一的背景事实：旧城守门人曾签下不可撤销的契约。";
    const ability="只有结构化字段中的独特能力，Markdown没有这段。";
    const content=`# 守门人\n- 简介：${bio}\n- 限制与冲突：夜间失声\n其他仅存于正文的完整注记。`;
    await agent.generateCyclePlan({...request,character:{agents:[{name:"守门人",bio,abilities:ability,conflict:"夜间失声",content}]}});
    const prompt=vi.mocked(chatCompletion).mock.calls[0][2][1].content;
    expect(prompt.split(bio)).toHaveLength(2);
    expect(prompt).toContain(ability);
    expect(prompt).toContain("其他仅存于正文的完整注记");
    expect(prompt).toContain("夜间失声");
  });

  it("generates the whole-book catalog batch by batch without a planning marker and forwards cancellation", async () => {
    mockGeneration();
    const { agent, request } = setup();
    const result = await agent.generateCyclePlan(request);
    expect(result.output.volumePlan?.volumeId).toBe("B2");
    // 全书目录：第一次出目录就生成到最后一章（两卷各两轮）。
    expect(result.output.catalog?.flatMap(v => v.cycles.flatMap(c => c.chapters.map(ch => ch.chapter_num)))).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(result.output.active_chapter.scenes).toEqual([]);
    const ids = vi.mocked(chatCompletion).mock.calls.map(c => c[3]?.requestId);
    expect(ids).toEqual(["B1:structure", "B1-S1", "B1-S2", "B2:structure", "B2-S1", "B2-S2"].map(id => `cycle-request:${id}`));
    const call = vi.mocked(chatCompletion).mock.calls[3];
    expect(call[3]).toMatchObject({ responseFormat: { type: "json_object" }, signal: request.signal, retry: false });
    expect(call[2][1].content).toContain("古城");
    expect(call[2][1].content).not.toContain("不应重复传入的两万字总纲");
  });

  it("repairs invalid structure JSON once and includes both calls in usage", async () => {
    mockGeneration();
    vi.mocked(chatCompletion).mockResolvedValueOnce({ content: "这是卷纲，尚无 JSON", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const { agent, request } = setup();
    const result = await agent.generateCyclePlan(request);
    expect(result.output.chapters).toHaveLength(10);
    // 结构打回重做 1 次 + 全书 6 次调用。
    expect((result.usage as { tokens: number }).tokens).toBe(14);
    expect(vi.mocked(chatCompletion).mock.calls[1][2].at(-1)?.content).toContain("保留已有内容和全部字段");
  });

  it("keeps duplicate chapter identity errors in the shared format repair path without a new batch fallback", async () => {
    const bad = directory(21);
    bad.chapters[1].chapter_num = 23;
    vi.mocked(chatCompletion).mockResolvedValueOnce(response(structure)).mockResolvedValue(response(bad));
    const { agent, request } = setup();
    await expect(agent.generateCyclePlan(request)).rejects.toThrow("不能重复");
    expect(chatCompletion).toHaveBeenCalledTimes(4);
    expect(vi.mocked(chatCompletion).mock.calls.slice(1).every(call => call[3]?.requestId === "cycle-request:B1-S1")).toBe(true);
  });

  it("resumes a failed directory without regenerating the saved structure", async () => {
    mockGeneration();
    const generate = vi.mocked(chatCompletion).getMockImplementation()!;
    vi.mocked(chatCompletion).mockImplementation(async (...args) => {
      if (args[3]?.requestId?.endsWith(":B2-S2")) throw new Error("目录中断");
      return generate(...args);
    });
    const { agent, request } = setup();
    await expect(agent.generateCyclePlan(request)).rejects.toThrow("目录中断");
    vi.mocked(chatCompletion).mockClear();
    mockGeneration();
    const resumed = await agent.generateCyclePlan(request);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect(vi.mocked(chatCompletion).mock.calls[0][3]?.requestId).toBe("cycle-request:B2-S2");
    expect(resumed.output.chapters.map(c => c.chapter_num)).toEqual(Array.from({ length: 10 }, (_, i) => 21 + i));
  });

  it("later small cycles reuse the catalog without calling the model", async () => {
    mockGeneration();
    const { agent, request } = setup();
    const first = await agent.generateCyclePlan(request);
    vi.mocked(chatCompletion).mockClear();
    async function* previousPlans() {
      yield first.output;
      throw new Error("A complete, matching catalog already covered every volume.");
    }
    const publish = vi.fn(async () => undefined);
    const second = await agent.generateCyclePlan({ ...request, activeChapterNum: 31, previousPlans: previousPlans(), onChapterPlan: publish });
    expect(publish).toHaveBeenCalledOnce();
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(second.output.chapters[0]?.chapter_num).toBe(31);
  });
});
