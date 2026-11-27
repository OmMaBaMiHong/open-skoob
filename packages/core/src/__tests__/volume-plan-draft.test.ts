import { beforeEach, expect, it, vi } from "vitest";
import { generateVolumeCyclePlan } from "../creation-loop/volume-cycle-plan.js";
import { __resetBookPersistence, getBookPersistence } from "../state/book-persistence.js";
import { chatCompletion } from "../llm/provider.js";

vi.mock("../llm/provider.js", async original => ({ ...await original<typeof import("../llm/provider.js")>(), chatCompletion: vi.fn() }));
vi.mock("../creation-loop/skill-assembly.js", () => ({ getStepSkillProtocol: async () => ({}), renderSkill: () => "规划要求", getChapterOutlineDirectorySpec: async () => "章纲要素标准" }));
vi.mock("../realm/store.js", () => ({ readBookRealmLadders: async () => null }));
vi.mock("../creation-loop/source-reference.js", () => ({ sourceReferenceBase: () => ({}), sourceReferenceOrSkip: async () => "" }));

const structure = { smallCycles: [{ title: "原有循环", goal: "保留既有事件", chapterCount: 1 }] };
const directory = { chapters: [{ chapter_num: 1, title: "第一章", summary: "因果摘要", ending_hook: "后续线索" }] };
const response = (value: unknown) => ({ content: JSON.stringify(value), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
const request = () => ({ input: { bookId: "volume-draft", language: "zh", strategy: "fast", chapterWordCount: 2000 },
  worldview: {}, titleSynopsis: {}, outline: { bigCycles: [{ id: "B1", title: "第一卷", goal: "本卷目标", chapterRange: "1-1" }] }, character: {},
  activeChapterNum: 1, signal: new AbortController().signal, tianyanContext: "" });
beforeEach(() => { __resetBookPersistence(); vi.mocked(chatCompletion).mockReset(); });

it("continues the saved partial volume output without replacing its prefix", async () => {
  const partial = '{"smallCycles":[{"title":"已保存半截';
  const readGenerationDraft = vi.fn(async (stage: string) => stage.endsWith(":structure") ? { text: partial, structured: true, phase: "delta" } : null);
  vi.mocked(chatCompletion).mockResolvedValueOnce({ ...response(structure), content: '继续完善","goal":"保留既有事件","chapterCount":1}]}' }).mockResolvedValueOnce(response(directory));
  const result = await generateVolumeCyclePlan({ client: {}, model: "model", projectRoot: "/tmp", readGenerationDraft } as never, request() as never);
  expect(result.output.chapters[0]?.title).toBe("第一章");
  expect(vi.mocked(chatCompletion).mock.calls[0]![2]).toContainEqual({ role: "assistant", content: partial });
  expect(readGenerationDraft).toHaveBeenCalledWith("volume-plan-B1:structure", expect.any(String));
  expect(vi.mocked(chatCompletion).mock.calls[0]![3]?.responseFormat).toBeUndefined();
});

it("keeps the original volume prefix through a second interrupted continuation", async () => {
  const prefix = '{"smallCycles":[{"title":"已保存的付费长片段';
  const drafts = new Map<string, { text: string; structured: boolean; phase: string }>();
  let pending = "";
  const context = { client: {}, model: "model", projectRoot: "/tmp",
    readGenerationDraft: async (stage: string, key: string) => drafts.get(key) ?? (stage.endsWith(":structure") ? { text: prefix, structured: true, phase: "delta" } : null),
    onStageText: async (event: { phase: string; text?: string; dependencyKey?: string }) => {
      if (event.phase === "start") pending = "";
      if (event.phase === "delta" && event.dependencyKey) {
        pending += event.text ?? "";
        drafts.set(event.dependencyKey, { text: pending, structured: true, phase: "delta" });
      }
    },
  };
  vi.mocked(chatCompletion).mockImplementationOnce(async (_client, _model, _messages, options) => {
    await options?.onTextDelta?.("继续片段");
    throw new Error("user paused again");
  });
  await expect(generateVolumeCyclePlan(context as never, request() as never)).rejects.toThrow("user paused again");
  expect([...drafts.values()][0]?.text).toBe(prefix + "继续片段");
  vi.mocked(chatCompletion).mockResolvedValueOnce({ ...response(structure), content: '","goal":"保留既有事件","chapterCount":1}]}' }).mockResolvedValueOnce(response(directory));
  await generateVolumeCyclePlan(context as never, request() as never);
  expect(vi.mocked(chatCompletion).mock.calls[1]![2].at(-2)).toEqual({ role: "assistant", content: prefix + "继续片段" });
});

it("reuses complete schema-valid volume output without generating that batch again", async () => {
  const readGenerationDraft = vi.fn(async (stage: string) => stage.endsWith(":structure") ? { text: JSON.stringify(structure), structured: true, phase: "delta" } : null);
  vi.mocked(chatCompletion).mockResolvedValueOnce(response(directory));
  await generateVolumeCyclePlan({ client: {}, model: "model", projectRoot: "/tmp", readGenerationDraft } as never, request() as never);
  expect(chatCompletion).toHaveBeenCalledOnce();
  expect(vi.mocked(chatCompletion).mock.calls[0]![2][1]?.content).toContain("本批只展开小循环");
});

it("reworks only the current saved directory on an explicit empty-feedback generation and reuses that result on resume",async()=>{
 const context={client:{},model:"model",projectRoot:"/tmp"};
 vi.mocked(chatCompletion).mockResolvedValueOnce(response(structure)).mockResolvedValueOnce(response(directory));
 const first=await generateVolumeCyclePlan(context as never,request() as never);
 const rework={...request(),input:{...request().input,creationGenerationRevision:"rejected-event"},previousPlans:[first.output]};
 vi.mocked(chatCompletion).mockClear().mockResolvedValueOnce(response({chapters:[{...directory.chapters[0],title:"作者明确重做的新目录"}]}));
 const changed=await generateVolumeCyclePlan(context as never,rework as never);
 expect(chatCompletion).toHaveBeenCalledOnce();
 expect(changed.output.chapters[0]?.title).toBe("作者明确重做的新目录");
 expect(changed.output.volumePlan?.generationRevision).toBe("rejected-event");
 vi.mocked(chatCompletion).mockClear();
 const resumed=await generateVolumeCyclePlan(context as never,{...rework,previousPlans:[changed.output]} as never);
 expect(chatCompletion).not.toHaveBeenCalled();
 expect(resumed.output.chapters[0]?.title).toBe("作者明确重做的新目录");
});

it("keeps old completed checkpoints while an explicit new generation creates its own directory checkpoints",async()=>{
 const context={client:{},model:"model",projectRoot:"/tmp"};
 vi.mocked(chatCompletion).mockResolvedValueOnce(response(structure)).mockResolvedValueOnce(response(directory));
 await generateVolumeCyclePlan(context as never,request() as never);
 const oldFiles=await getBookPersistence().listFiles("volume-draft");
 vi.mocked(chatCompletion).mockClear().mockResolvedValueOnce(response(structure)).mockResolvedValueOnce(response(directory));
 await generateVolumeCyclePlan(context as never,{...request(),input:{...request().input,creationGenerationRevision:"rejected-event"}} as never);
 expect(chatCompletion).toHaveBeenCalledTimes(2);
 const currentFiles=await getBookPersistence().listFiles("volume-draft");
 expect(currentFiles.length).toBeGreaterThan(oldFiles.length);
 expect(oldFiles.every(path=>currentFiles.includes(path))).toBe(true);
});
