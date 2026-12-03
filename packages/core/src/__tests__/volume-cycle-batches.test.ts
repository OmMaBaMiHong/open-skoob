/**
 * 全书章节目录（2026-10-01 老板口径）：第一次出目录就生成到最后一章——按卷、按小循环一批一批调模型；
 * 前端先看到整本书的剧情目录，正文后面逐章补。
 *   - 每章有标题、摘要、核心事件、章尾钩子；
 *   - 之后的小循环直接复用目录，不再调模型；
 *   - 卷前推演只为当前卷跑一次；
 *   - 旧书（只存了当前卷）补齐其余各卷，已有的卷不动；
 *   - 修改意见只重做当前这一批。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { OnStreamProgress } from "../llm/provider.js";

const files = new Map<string, string>();
vi.mock("../state/book-persistence.js", () => ({
  getBookPersistence: () => ({
    readFile: async (bookId: string, path: string) => files.get(`${bookId}/${path}`) ?? null,
    putFile: async (bookId: string, path: string, content: string) => { files.set(`${bookId}/${path}`, content); },
  }),
}));
vi.mock("../creation-loop/source-reference.js", () => ({
  sourceReferenceBase: () => ({}),
  sourceReferenceOrSkip: async () => "",
}));
const preVolumeSimulation = vi.fn(async () => "卷前推演精华：宁王暗中串联");
vi.mock("../creation-loop/simulation-hooks-registry.js", () => ({
  getSimulationHooks: () => ({ preVolumeSimulation }),
}));
const chatMock = vi.fn();
const responseState = vi.hoisted(() => ({ finishReason: undefined as string | undefined }));
vi.mock("../llm/provider.js", () => ({
  // 按首条 user 指令应答（打回重做时最后一条是「修正当前批次」，指令仍在首条里）。
  chatCompletion: async (_client: unknown, _model: string, messages: Array<{ role: string; content: string }>, options: { requestId?: string; onStreamProgress?: OnStreamProgress }) => ({
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    finishReason: responseState.finishReason,
    content: chatMock(messages.find(m => m.role === "user")!.content, options.requestId ?? "", options.onStreamProgress),
  }),
}));

import { generateVolumeCyclePlan } from "../creation-loop/volume-cycle-plan.js";
import type { CyclePlanOutput } from "../creation-loop/cycle-plan-adapter.js";

function respond(prompt: string, requestId: string): string {
  if (requestId.endsWith("V1:initial") || requestId.endsWith("V2:initial")) {
    const firstVolume = requestId.endsWith("V1:initial");
    const numbers = firstVolume ? [1, 2, 3] : [6, 7, 8];
    return JSON.stringify({
      smallCycles: firstVolume ? [{ title: "暗流", goal: "宁王试探", chapterCount: 3 }, { title: "摊牌", goal: "兵变", chapterCount: 2 }] : [{ title: "收束", goal: "清算", chapterCount: 3 }],
      chapters: numbers.map(chapter_num => ({ chapter_num, title: `第${chapter_num}章名`, summary: `第${chapter_num}章摘要`, core_event: `第${chapter_num}章事件`, ending_hook: `第${chapter_num}章钩子` })), agents: [],
    });
  }
  if (requestId.endsWith("V1:structure")) return JSON.stringify({ smallCycles: [{ title: "暗流", goal: "宁王试探", chapterCount: 3 }, { title: "摊牌", goal: "兵变", chapterCount: 2 }] });
  if (requestId.endsWith("V2:structure")) return JSON.stringify({ smallCycles: [{ title: "收束", goal: "清算", chapterCount: 3 }] });
  const [, from, to] = /第(\d+)–(\d+)章。/u.exec(prompt) ?? [];
  const chapters = [];
  for (let n = Number(from); n <= Number(to); n += 1) {
    chapters.push({ chapter_num: n, title: `第${n}章名`, summary: `第${n}章摘要`, core_event: `第${n}章事件`, ending_hook: `第${n}章钩子` });
  }
  return JSON.stringify({ chapters, agents: [] });
}

const context = { client: {}, model: "test", onStageText: () => undefined } as never;
const request = (activeChapterNum: number, previousPlans: CyclePlanOutput[] = [], reviewFeedback?: string) => ({
  input: { bookId: "bk", chapterWordCount: 3000, language: "zh", strategy: "simulate" },
  signal: new AbortController().signal, requestId: "r",
  worldview: {}, titleSynopsis: {}, character: {}, tianyanContext: "",
  outline: { storyOverview: "总纲", bigCycles: [
    { id: "V1", title: "第一卷", goal: "立足", chapterRange: "1-5" },
    { id: "V2", title: "第二卷", goal: "清算", chapterRange: "6-8" },
  ] },
  activeChapterNum, previousPlans, reviewFeedback, catalogMode: "full",
}) as never;
const allChapters = (output: CyclePlanOutput) => (output.catalog ?? []).flatMap(v => v.cycles.flatMap(c => c.chapters.map(ch => ch.chapter_num)));
const ids = () => chatMock.mock.calls.map(c => String(c[1]).replace(/^r:/u, ""));
const cycleRequest = (chapter: number, previousPlans: CyclePlanOutput[] = [], feedback?: string) => ({
  ...(request(chapter, previousPlans, feedback) as Parameters<typeof generateVolumeCyclePlan>[1]),
  input: { bookId: "bk", chapterWordCount: 3000, language: "zh", strategy: "fast" },
});

beforeEach(() => {
  files.clear();
  responseState.finishReason = undefined;
  preVolumeSimulation.mockResolvedValue("卷前推演精华：宁王暗中串联");
  chatMock.mockReset().mockImplementation(respond);
  preVolumeSimulation.mockClear();
});

it.each(["fast", "simulate"])("limits the default catalog to the current cycle for %s", async strategy => {
  const input = { ...cycleRequest(1), catalogMode: undefined };
  const first = (await generateVolumeCyclePlan(context, { ...input, input: { ...input.input, strategy } })).output;
  expect(ids()).toEqual(["V1:structure", "V1-S1"]);
  expect(allChapters(first)).toEqual([1, 2, 3]);
  chatMock.mockClear();
  const next = (await generateVolumeCyclePlan(context, { ...cycleRequest(4, [first]), catalogMode: "cycle", input: { ...input.input, strategy } })).output;
  expect(ids()).toEqual(["V1-S2"]);
  expect(allChapters(next)).toEqual([1, 2, 3, 4, 5]);
  chatMock.mockClear();
  const full = (await generateVolumeCyclePlan(context, { ...cycleRequest(4, [next]), catalogMode: "full" })).output;
  expect(ids()).toEqual(["V2:structure", "V2-S1"]);
  expect(allChapters(full)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(full.volumePlan!.cycles[0]).toEqual(first.volumePlan!.cycles[0]);
  chatMock.mockClear();
  const retained = (await generateVolumeCyclePlan(context, { ...cycleRequest(6, [full]), catalogMode: "cycle" })).output;
  expect(chatMock).not.toHaveBeenCalled();
  expect(retained.catalog).toEqual(full.catalog);
});

describe("全书章节目录", () => {
  it("streams planning thoughts without adding them to the returned plan or its draft", async () => {
    const onThinkingText = vi.fn();
    const onStreamProgress = vi.fn();
    const onStageText = vi.fn();
    const progress = {
      elapsedMs: 10, totalChars: 0, chineseChars: 0, status: "streaming",
      phase: "reasoning", reasoningDelta: "正在推敲循环目标",
    } as const;
    chatMock.mockImplementationOnce((prompt: string, requestId: string, report?: OnStreamProgress) => {
      report?.(progress);
      return respond(prompt, requestId);
    });
    const { output } = await generateVolumeCyclePlan(
      { client: {}, model: "test", onThinkingText, onStreamProgress, onStageText } as never, cycleRequest(1),
    );
    expect(onThinkingText).toHaveBeenCalledExactlyOnceWith(progress.reasoningDelta, expect.any(String));
    expect(onStreamProgress).toHaveBeenCalledExactlyOnceWith(progress);
    expect(JSON.stringify(onStageText.mock.calls)).not.toContain(progress.reasoningDelta);
    expect(output.chapters.map(chapter => chapter.chapter_num)).toEqual([1, 2, 3]);
  });

  it("recovers the paid first-cycle draft before generating the rest of the catalog", async () => {
    const draft = {
      ...JSON.parse(respond("", "V1:initial")),
      roles: [{ name: "信使", tier: "minor", bio: "送信" }],
      entities: [{ name: "信使", type: "人物", description: "送信" }], relations: [],
    };
    const readGenerationDraft = async (stage: string) => stage === "volume-plan-V1:initial"
      ? { text: JSON.stringify(draft), structured: true }
      : null;
    const { output } = await generateVolumeCyclePlan(
      { client: {}, model: "test", readGenerationDraft } as never, cycleRequest(1),
    );
    expect(ids()).toEqual(["V1-S2", "V2:structure", "V2-S1"]);
    expect(allChapters(output)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(output.roles).toMatchObject([{ name: "信使", bio: "送信" }]);
    expect(output.relations).toEqual([]);
    expect(preVolumeSimulation).not.toHaveBeenCalled();
  });

  it.each(["fast", undefined])("generates and reuses the full catalog with strategy %s", async strategy => {
    const initial = cycleRequest(1);
    const { output } = await generateVolumeCyclePlan(context, { ...initial, input: { ...initial.input, strategy } });
    expect(ids()).toEqual(["V1:structure", "V1-S1", "V1-S2", "V2:structure", "V2-S1"]);
    expect(allChapters(output)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    chatMock.mockClear();
    const { output: later } = await generateVolumeCyclePlan(context, cycleRequest(6, [output]));
    expect(later.chapters.map(chapter => chapter.chapter_num)).toEqual([6, 7, 8]);
    expect(chatMock).not.toHaveBeenCalled();
    expect(preVolumeSimulation).not.toHaveBeenCalled();
  });

  it("fills the rest of an existing fast catalog without rewriting confirmed entries", async () => {
    const { output: complete } = await generateVolumeCyclePlan(context, cycleRequest(1));
    const volume = { ...complete.volumePlan!, cycles: complete.volumePlan!.cycles.slice(0, 1) };
    const prior = { ...complete, volumePlan: volume, catalog: [volume] };
    chatMock.mockClear();
    const { output } = await generateVolumeCyclePlan(context, cycleRequest(4, [prior]));
    expect(ids()).toEqual(["V1-S2", "V2:structure", "V2-S1"]);
    expect(output.volumePlan!.cycles[0]).toEqual(volume.cycles[0]);
    expect(allChapters(output)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(preVolumeSimulation).not.toHaveBeenCalled();
  });

  it("复用旧分段执行已付费的结构，切到fast后只恢复目录", async () => {
    chatMock.mockImplementationOnce(respond).mockImplementationOnce(() => { throw new Error("目录失败"); });
    await expect(generateVolumeCyclePlan(context, request(1))).rejects.toThrow("目录失败");
    chatMock.mockClear().mockImplementation(respond);
    const { output } = await generateVolumeCyclePlan(context, cycleRequest(1));
    expect(ids()).toEqual(["V1-S1", "V1-S2", "V2:structure", "V2-S1"]);
    expect(allChapters(output)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("复用旧分段执行已付费的结构和当前目录，不重写成功字节", async () => {
    chatMock.mockImplementationOnce(respond).mockImplementationOnce(respond).mockImplementationOnce(() => { throw new Error("后续循环中断"); });
    await expect(generateVolumeCyclePlan(context, request(1))).rejects.toThrow("后续循环中断");
    const paid = new Map([...files].filter(([, value]) => {
      try { return ["V1:structure", "V1-S1"].includes(JSON.parse(value).key); } catch { return false; }
    }));
    expect(paid.size).toBe(2);
    chatMock.mockClear();
    const result = await generateVolumeCyclePlan(context, cycleRequest(1));
    expect(result.output.chapters.map(chapter => chapter.chapter_num)).toEqual([1, 2, 3]);
    expect(ids()).toEqual(["V1-S2", "V2:structure", "V2-S1"]);
    for (const [path, bytes] of paid) expect(files.get(path)).toBe(bytes);
  });

  it("第一次出目录就生成到最后一章：逐卷、逐小循环一批一批", async () => {
    const { output } = await generateVolumeCyclePlan(context, request(1));
    expect(allChapters(output)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(ids()).toEqual(["V1:structure", "V1-S1", "V1-S2", "V2:structure", "V2-S1"]);
    expect(output.chapters.map(ch => ch.chapter_num)).toEqual([1, 2, 3]);
    expect(output.chapters[0]).toMatchObject({ core_event: "第1章事件", ending_hook: "第1章钩子" });
    // 卷前推演只为当前卷跑；后面的卷承接前面各卷的概要（带末章钩子）。
    expect(preVolumeSimulation).toHaveBeenCalledTimes(1);
    expect(String(chatMock.mock.calls[3]![0])).toContain("第5章钩子");
  });

  it("之后任何一章的出目录步骤都复用目录，不调模型（包括后面的卷）", async () => {
    const first = (await generateVolumeCyclePlan(context, request(1))).output;
    chatMock.mockClear();
    preVolumeSimulation.mockClear();
    for (const chapter of [2, 4, 7]) {
      const again = (await generateVolumeCyclePlan(context, request(chapter, [first]))).output;
      expect(again.chapters.some(ch => ch.chapter_num === chapter)).toBe(true);
      expect(allChapters(again)).toHaveLength(8);
    }
    expect(chatMock).not.toHaveBeenCalled();
    expect(preVolumeSimulation).not.toHaveBeenCalled();
  });

  it("旧书只存了当前卷：补齐其余各卷，已有的卷不动、不重跑推演", async () => {
    const first = (await generateVolumeCyclePlan(context, request(1))).output;
    const legacy = { ...first, catalog: undefined, volumePlan: { ...first.volumePlan!, structure: undefined, simulation: undefined } } as CyclePlanOutput;
    chatMock.mockClear();
    preVolumeSimulation.mockClear();
    const filled = (await generateVolumeCyclePlan(context, request(2, [legacy]))).output;
    expect(ids()).toEqual(["V2:structure", "V2-S1"]);
    expect(allChapters(filled)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(preVolumeSimulation).not.toHaveBeenCalled();
  });

  it("修改意见只重做当前这一批", async () => {
    const first = (await generateVolumeCyclePlan(context, request(1))).output;
    chatMock.mockClear();
    const revised = (await generateVolumeCyclePlan(context, request(4, [first], "兵变提前到第4章"))).output;
    expect(ids()).toEqual(["V1-S2"]);
    expect(allChapters(revised)).toHaveLength(8);
  });

  it("个别章缺钩子不拦整批（不设硬门槛），提示词里要求每章写钩子", async () => {
    chatMock.mockImplementation((prompt: string, requestId: string) => {
      const text = respond(prompt, requestId);
      if (requestId.endsWith(":structure")) return text;
      const parsed = JSON.parse(text) as { chapters: Array<Record<string, unknown>> };
      delete parsed.chapters[0]!.ending_hook;
      return JSON.stringify(parsed);
    });
    const { output } = await generateVolumeCyclePlan(context, request(1));
    expect(output.chapters[0]!.ending_hook).toBe("");
    expect(output.chapters[1]!.ending_hook).toBe("第2章钩子");
    expect(String(chatMock.mock.calls.at(-1)![0])).toMatch(/chapter_num\/title\/summary\/core_event\/ending_hook 为必填/);
  });
});


it("accepts complete volume JSON even when the provider marks it length", async () => {
  responseState.finishReason = "length";
  const result = await generateVolumeCyclePlan(context, request(1));
  expect(allChapters(result.output)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
});

it("keeps an incomplete returned directory visible without automatically buying missing chapters", async () => {
  chatMock.mockImplementation((prompt: string, requestId: string) => {
    const raw = respond(prompt, requestId);
    if (requestId.endsWith(":structure")) return raw;
    const output = JSON.parse(raw);
    output.chapters = output.chapters.filter((chapter: { chapter_num: number }) => chapter.chapter_num !== 2);
    return JSON.stringify(output);
  });
  const result = await generateVolumeCyclePlan(context, cycleRequest(1));
  expect(result.output.chapters.map(chapter => chapter.chapter_num)).toEqual([1, 3]);
  expect(ids()).toEqual(["V1:structure", "V1-S1", "V1-S2", "V2:structure", "V2-S1"]);
  expect(result.output).toMatchObject({ pendingChapters: [2] });
});

it("resumes a confirmed short volume structure by planning only its tail", async () => {
  const { output: full } = await generateVolumeCyclePlan(context, cycleRequest(1));
  const volume = { ...full.volumePlan!, cycles: full.volumePlan!.cycles.slice(0, 1), structure: full.volumePlan!.structure?.slice(0, 1) };
  const prior = { ...full, volumePlan: volume, catalog: [volume] };
  chatMock.mockReset().mockImplementation((prompt: string, requestId: string) => {
    if (requestId.endsWith("V1:structure:4")) {
      expect(prompt).toContain("只补第4–5章");
      return JSON.stringify({ smallCycles: [{ title: "摊牌", goal: "兵变", chapterCount: 2 }] });
    }
    return respond(prompt, requestId);
  });
  const { output } = await generateVolumeCyclePlan(context, cycleRequest(4, [prior]));
  expect(ids()).toEqual(["V1:structure:4", "V1-S2", "V2:structure", "V2-S1"]);
  expect(output.active_chapter.chapter_num).toBe(4);
  expect(output.volumePlan?.pendingChapters).toBeUndefined();
  expect(output.volumePlan?.cycles[0]).toEqual(volume.cycles[0]);

  chatMock.mockClear();
  expect((await generateVolumeCyclePlan(context, cycleRequest(4, [output]))).output).toEqual(output);
  expect(chatMock).not.toHaveBeenCalled();
});

it("repairs genuinely malformed JSON through the shared helper and then reuses the paid result", async () => {
  let malformed = true;
  chatMock.mockImplementation((prompt: string, requestId: string) => {
    if (malformed) { malformed = false; return '{"chapters":}'; }
    return respond(prompt, requestId);
  });
  const first = await generateVolumeCyclePlan(context, cycleRequest(1));
  expect(first.output.chapters).toHaveLength(3);
  expect(ids()).toEqual(["V1:structure", "V1:structure", "V1-S1", "V1-S2", "V2:structure", "V2-S1"]);
  chatMock.mockClear();
  expect((await generateVolumeCyclePlan(context, cycleRequest(1))).output).toEqual(first.output);
  expect(chatMock).not.toHaveBeenCalled();
});

it("persists and reuses the complete simulation digest beyond 12000 characters", async () => {
  const simulation = "卷前推演精华：" + "完整事件。".repeat(3500) + "最后的关键线索";
  preVolumeSimulation.mockResolvedValueOnce(simulation);
  const first = await generateVolumeCyclePlan(context, request(1));
  expect(first.output.volumePlan?.simulation).toBe(simulation);
  const recovered = await generateVolumeCyclePlan(context, request(1, [first.output]));
  expect(recovered.output.volumePlan?.simulation).toBe(simulation);
  expect(preVolumeSimulation).toHaveBeenCalledOnce();
});


function fixedVolumeRequest(activeChapterNum = 1) {
  const base = cycleRequest(activeChapterNum);
  return { ...base, outline: { storyOverview: "总纲", bigCycles: [
    { id: "V1", title: "第一卷", goal: "立足", chapterRange: activeChapterNum > 10 ? "1-30" : "1-10" },
  ] } };
}
const returnedChapter = (chapter_num: number) => ({ chapter_num, title: `第${chapter_num}章名`, summary: "已付费目录摘要", ending_hook: "悬念" });

it.each([
  { label: "only the first chapter of ten", active: 1, counts: [10], numbers: [1], range: "1-10", pending: [2,3,4,5,6,7,8,9,10], accepted: [1], unassigned: [] },
  { label: "the wrong first cycle when the second is active", active: 16, counts: [15,15], numbers: Array.from({ length:15 }, (_, i) => i+1), range: "16-30", pending: Array.from({ length:15 }, (_, i) => i+16), accepted: [], unassigned: Array.from({ length:15 }, (_, i) => i+1) },
  { label: "an explicitly empty directory", active: 1, counts: [10], numbers: [], range: "1-10", pending: [1,2,3,4,5,6,7,8,9,10], accepted: [], unassigned: [] },
])("preserves the fixed cycle and paid result for $label without buying missing content", async fixture => {
  const onChapterPlan = vi.fn(async (_batch: { readonly chapters: ReadonlyArray<{ readonly chapter_num: number }> }) => undefined);
  const run = { ...fixedVolumeRequest(fixture.active), onChapterPlan };
  const chapters = fixture.numbers.map(returnedChapter);
  chatMock.mockImplementation(() => JSON.stringify({
    smallCycles: fixture.counts.map((chapterCount, index) => ({ title: `循环${index+1}`, goal: "已定循环目标", chapterCount })),
    chapters, relations: [],
  }));
  const first = await generateVolumeCyclePlan(context, run);
  expect(ids()).toEqual(["V1:structure", ...fixture.counts.map((_, i) => "V1-S" + (i + 1))]);
  expect(first.output.chapter_range).toBe(fixture.range);
  expect(first.output.cycle.chapter_range).toBe(fixture.range);
  expect(first.output.cycle.target_word_count).toBe(fixture.counts.at(-1)! * 3000);
  expect(first.output.volumePlan?.structure?.map(cycle => cycle.chapterCount)).toEqual(fixture.counts);
  expect(first.output.chapters.map(chapter => chapter.chapter_num)).toEqual(fixture.accepted);
  expect(first.output.pendingChapters).toEqual(fixture.pending);
  expect(first.output.volumePlan?.pendingChapters).toEqual(fixture.pending);
  expect(first.output).toMatchObject({ pendingEffects: true });
  expect((first.output as unknown as { unassignedChapters?: { chapter_num:number }[] }).unassignedChapters?.map(chapter => chapter.chapter_num) ?? []).toEqual(fixture.unassigned);
  if (fixture.accepted.includes(fixture.active)) expect(first.output.active_chapter?.chapter_num).toBe(fixture.active);
  else expect(first.output.active_chapter).toBeUndefined();
  expect(onChapterPlan.mock.calls.flatMap(([batch]) => batch.chapters.map(chapter => chapter.chapter_num))).toEqual(fixture.numbers);
  const paidBytes = new Map(files);
  chatMock.mockClear(); onChapterPlan.mockClear();
  const resumed = await generateVolumeCyclePlan(context, run);
  expect(resumed.output).toEqual(first.output);
  expect(chatMock).not.toHaveBeenCalled();
  for (const [path, bytes] of paidBytes) expect(files.get(path)).toBe(bytes);
  const fromPreviousPlan = await generateVolumeCyclePlan(context, { ...run, previousPlans:[first.output] });
  expect(fromPreviousPlan.output).toEqual(first.output);
  expect(chatMock).not.toHaveBeenCalled();
});

it("restores the paid current-cycle directory without applying it to earlier cycles", async () => {
  const draft = JSON.stringify({
    smallCycles: [{ title:"前轮",goal:"前轮目标",chapterCount:15 },{ title:"本轮",goal:"本轮目标",chapterCount:15 }],
    chapters: Array.from({length:15},(_,i)=>returnedChapter(i+16)), relations: [],
  });
  const readGenerationDraft = async (stage: string) => stage === "volume-plan-V1:initial" ? { text: draft, structured: true } : null;
  const result = await generateVolumeCyclePlan({client:{},model:"test",readGenerationDraft} as never, fixedVolumeRequest(16));
  expect(ids()).toEqual(["V1-S1"]);
  expect(allChapters(result.output)).toEqual(Array.from({length:30},(_,i)=>i+1));
  expect(result.output.chapter_range).toBe("16-30");
  expect(result.output.chapters.map(chapter=>chapter.chapter_num)).toEqual(Array.from({length:15},(_,i)=>i+16));
  expect(result.output.active_chapter?.chapter_num).toBe(16);
  expect(result.output.pendingChapters).toBeUndefined();
});

it("fills the missing entries of a confirmed 1–12 cycle, preserving chapter 9 across restart", async () => {
  const request = cycleRequest(1);
  const outline = { bigCycles: [{ id: "V1", title: "卷一", goal: "查明来历", chapterRange: "1-12" }] };
  chatMock.mockImplementationOnce(() => JSON.stringify({
    smallCycles: [{ title: "追索", goal: "找到证人", chapterCount: 12 }],
  })).mockImplementationOnce(() => JSON.stringify({ chapters: [returnedChapter(9)] }));
  const { output: saved } = await generateVolumeCyclePlan(context, { ...request, outline });
  const ninth = saved.chapters[0]!;
  const wanted = [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12];
  const repair = { ...request, outline, cycleToComplete: { plan: saved, missingChapter: 10 } };
  chatMock.mockReset().mockImplementationOnce(() => JSON.stringify({ chapters: [
    ...wanted.slice(0, 5).map(returnedChapter), { ...returnedChapter(9), title: "模型试图改写已有章节" }, returnedChapter(13),
  ] })).mockImplementationOnce(() => { throw new Error("upstream unavailable"); });
  await expect(generateVolumeCyclePlan(context, repair)).rejects.toThrow();
  chatMock.mockReset().mockImplementation(() => JSON.stringify({ chapters: wanted.slice(5).map(returnedChapter) }));
  const { output } = await generateVolumeCyclePlan(context, { ...repair, input: { ...repair.input, creationGenerationRevision: "retry-after-503" } });
  expect(chatMock).toHaveBeenCalledTimes(1);
  expect(ids()[0]).toContain("missing:6-7-8-10-11-12");
  expect(output.chapters.map(ch => ch.chapter_num)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  expect(output.chapters[8]).toEqual(ninth);
  expect(output.pendingChapters).toBeUndefined();
  expect(output.pendingEffects).toBeUndefined();
  expect(output.volumePlan?.cycles[0]?.chapters).toEqual(output.chapters);
  expect(output.catalog?.[0]?.cycles[0]?.chapters).toEqual(output.chapters);
  expect(saved.chapters).toEqual([ninth]);
});
