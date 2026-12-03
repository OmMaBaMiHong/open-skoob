import { createSkillRegistry } from "../skills/registry.js";
import { parseSkillManifest } from "../skills/external-loader.js";
import { beforeEach, expect, it, vi } from "vitest";
import { CreationFoundationAgent, type CreationFoundationAgentContext } from "../agents/creation-foundation.js";
import { buildCreationLoopPlan } from "../creation-loop/model.js";
import { __resetBookPersistence } from "../state/book-persistence.js";
import { chatCompletion } from "../llm/provider.js";
import { CreationCycleAgent } from "../agents/creation-cycle.js";
import { ensureCreationChapterOutline } from "../agents/creation-chapter-detail.js";
import type { AgentContext } from "../agents/base.js";

vi.mock("../llm/provider.js", async original => ({ ...await original<typeof import("../llm/provider.js")>(), chatCompletion: vi.fn() }));
vi.mock("../creation-loop/skill-assembly.js", async original => ({ ...await original<typeof import("../creation-loop/skill-assembly.js")>(), getStepSkillProtocol: vi.fn().mockResolvedValue({ markdown: "保持作者确认的故事方向。" }) }));
vi.mock("../creation-loop/simulation-hooks-registry.js", async original => ({ ...await original<typeof import("../creation-loop/simulation-hooks-registry.js")>(), getSimulationHooks: () => ({ preVolumeSimulation: async () => "" }) }));

const input = { bookId: "stage-boundary-test", platform: "tomato" as const, language: "zh" as const, inspiration: "邮差寻找名字", genreId: "horror", style: "克制", templateIds: [], targetChapters: 500, chapterWordCount: 2000, strategy: "fast" as const };
const role = (name: string) => ({ name, tier: "minor", type: "background", persona: "与邮局契约相关的设定", appearance: "旧邮局中的事物", bio: "参与邮局契约事件。", goal: "查明契约来源", conflict: "契约限制", abilities: "记忆契约", relationships: "关联林簿与邮局", plot_weight: 20 });
const summary = { storyOverview: "林簿从邮局追查到契约来源，最终归还所有人的姓名。", bigCycles: [
  { title: "雨城邮局", goal: "找到名字被夺走的原因。", smallCycles: [{ title: "第一封信", goal: "接到来信并认识签收规则。", setting: "邮局内只有签收人能打开来信。" }] },
  { title: "契约源头", goal: "追到源头，解开契约并归还姓名。" },
], entities: [{ name: "林簿", type: "人物", description: "寻找姓名的邮差" }, { name: "签收规则", type: "规则", description: "只有签收人能开信" }], pendingHooks: [] };
function agent() {
  const instance = new CreationFoundationAgent({ model: "test", client: {}, projectRoot: "/tmp", skills: {} } as CreationFoundationAgentContext);
  vi.spyOn(instance as unknown as { buildCommonContext: () => Promise<unknown> }, "buildCommonContext").mockResolvedValue({ input, text: "邮差寻找名字" });
  return instance;
}
const response = (output: unknown) => ({ content: JSON.stringify(output), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
beforeEach(() => { __resetBookPersistence(); vi.mocked(chatCompletion).mockReset(); });

it("keeps worldview agent cards for the next stage", async () => {
  vi.mocked(chatCompletion).mockResolvedValue(response({ storyFrame: "邮局契约世界", bookRules: "签收必须付出记忆", roles: [role("林簿")] }));
  const result = await agent().generateWorldview({ input, signal: new AbortController().signal });
  expect(result.output).toMatchObject({ roles: [{ name: "林簿" }] });
  const prompt = vi.mocked(chatCompletion).mock.calls[0][2].map(m => m.content).join("\n");
  expect(prompt).not.toContain("不要生成书名、大纲或智能体");
});

it("reviews the independently generated synopsis before starting the outline", () => {
  const plan = buildCreationLoopPlan({ ...input, loopId: "loop", approvalPolicy: "review" });
  expect(plan.steps.find(s => s.type === "title_synopsis")?.requiresReview).toBe(true);
  expect(plan.steps.map(s => s.type)).toEqual(["intent", "worldview", "title_synopsis", "outline", "chapter_plan", "chapter_write", "anchor"]);
});

it("accepts a brief 500-chapter outline with unnumbered small-cycle concepts and archives every setting", async () => {
  vi.mocked(chatCompletion).mockImplementation(async (_client, _model, _messages, options) => {
    return response({ ...summary, roles: [role("旧站台"), role("林簿"), role("签收规则")] });
  });
  const result = await agent().generateOutline({ input, signal: new AbortController().signal, worldview: { storyFrame: "邮局契约", bookRules: "签收付出记忆", locations: [{ name: "旧站台", description: "进入邮局的入口" }] }, titleSynopsis: { title: "最后一封信", synopsis: "邮差寻找名字" } });
  expect(result.output.bigCycles).toHaveLength(2);
  expect(result.output.bigCycles?.[0]).toMatchObject({ smallCycles: [{ title: "第一封信", goal: "接到来信并认识签收规则。", setting: "邮局内只有签收人能打开来信。" }] });
  expect(result.output.volumeMap).toContain("签收规则");
  expect(result.output.roles?.map(r => r.name).sort()).toEqual(["旧站台", "林簿", "签收规则"].sort());
  const ids = vi.mocked(chatCompletion).mock.calls.map(c => c[3]?.requestId ?? "");
  expect(ids).toHaveLength(1);
  expect(ids.some(id => /detail-|handoff|payoffs|opening/.test(id))).toBe(false);
});

it.each([undefined, "保留签收规则的代价，不提前解开源头。"])("generates the whole-book catalog and reuses it with feedback %s", async (reviewFeedback) => {
  const context = { model: "test", client: {}, projectRoot: "/tmp" } as AgentContext;
  const request = { input: { ...input, strategy: "simulate", targetChapters: 40 }, signal: new AbortController().signal, requestId: "plan-test", worldview: {}, titleSynopsis: {}, character: {}, tianyanContext: "", activeChapterNum: 1,
    reviewFeedback, catalogMode: "full" as const,
    outline: { planningLevel: "summary", storyOverview: "邮差寻找名字", bigCycles: [
      { id: "B1", title: "雨城", chapterRange: "1-20", goal: "调查来信", smallCycles: [{ goal: "签收来信", setting: "签收要付出记忆" }] },
      { id: "B2", title: "源头", chapterRange: "21-40", goal: "归还姓名" },
    ] } };
  vi.mocked(chatCompletion).mockImplementation(async (_c, _m, _messages, options) => {
    const id = options?.requestId ?? "";
    if (id.endsWith(":structure")) return response({ smallCycles: [{ title: "收信", goal: "识别契约", chapterCount: 10 }, { title: "调查", goal: "找到线索", chapterCount: 10 }] });
    const start = ({ "B1-S1": 1, "B1-S2": 11, "B2-S1": 21, "B2-S2": 31 } as Record<string, number>)[id.split(":").at(-1) ?? ""] ?? 1;
    return response({ chapters: Array.from({ length: 10 }, (_, i) => ({ chapter_num: start + i, title: `来信${start + i}`, summary: `林簿调查来信${start + i}，识别契约代价。` })), agents: [{ name: "林簿", roleInCycle: "调查者" }] });
  });
  const planner = new CreationCycleAgent(context);
  const first = await planner.generateCyclePlan(request);
  expect(first.output.chapters).toHaveLength(10);
  expect(first.output.active_chapter.scenes).toEqual([]);
  // 全书目录：第一次出目录就生成到最后一章（两卷 × 两轮），之后的步骤只复用。
  expect(first.output.catalog?.map(v => v.volumeId)).toEqual(["B1", "B2"]);
  expect(first.output.catalog?.flatMap(v => v.cycles.flatMap(c => c.chapters.map(ch => ch.chapter_num)))).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  expect(chatCompletion).toHaveBeenCalledTimes(6);
  vi.mocked(chatCompletion).mockClear();
  const same = await planner.generateCyclePlan({ ...request, reviewFeedback: undefined, activeChapterNum: 5, previousPlans: [first.output] });
  expect(same.output.chapters[0].chapter_num).toBe(1);
  const next = await planner.generateCyclePlan({ ...request, reviewFeedback: undefined, activeChapterNum: 25, previousPlans: [first.output] });
  expect(next.output.chapters[0].chapter_num).toBe(21);
  expect(chatCompletion).not.toHaveBeenCalled();
});

it("reuses the saved current chapter detail after a writing failure", async () => {
  const context = { model: "test", client: {}, projectRoot: "/tmp" } as AgentContext;
  const request = { bookId: input.bookId, chapterNumber: 2, signal: new AbortController().signal, cyclePlan: { cycle: { id: "B1-S1" }, active_chapter: { chapter_num: 2, title: "签收", summary: "林簿签收来信，失去记忆。" } } };
  vi.mocked(chatCompletion).mockResolvedValue(response({ chapter_num: 2, title: "签收", scenes: [{ content: "林簿阅读签收条款，主动签下名字。" }] }));
  await ensureCreationChapterOutline(context, request);
  vi.mocked(chatCompletion).mockClear();
  const resumed = await ensureCreationChapterOutline(context, request);
  expect(resumed.cyclePlan.active_chapter).toMatchObject({ title: "签收", scenes: [{ content: "林簿阅读签收条款，主动签下名字。" }] });
  expect(chatCompletion).not.toHaveBeenCalled();
});

it("includes the selected mother-book evidence in fast worldview generation without simulation", async () => {
  // 世界观同一次响应带回智能体卡，不追加付费补产。
  vi.mocked(chatCompletion).mockResolvedValue(response({ storyFrame: "魔门世界", bookRules: "寿元有代价", roles: [{ tier: "major", name: "柴烧", type: "protagonist", persona: "被当柴烧的弟子", appearance: "焦痕遍身", bio: "魔门最底层的燃料。", goal: "活过下一炉", conflict: "宗门视他为耗材", abilities: "耐烧", relationships: "与炉工相熟", growth: "从柴到火", plot_weight: 99 }] }));
  // 母本事实随所选 novel-source 模板 Skill 进来（studio 按 Skill 的链接到图谱现查后附在正文里）。
  const source = parseSkillManifest(["---", "id: novel-source-mogate-aaaaaaaaaaaa", "name: 魔门 Skill", "description: 母本", "kind: novel-source", "---",
    "按需查询母本。", "", "## 母本《魔门》", "母本证据：人材按寿元分品，缴纳资粮。"].join("\n"), "db");
  const instance = new CreationFoundationAgent({ model: "test", client: {}, projectRoot: "/tmp", skills: createSkillRegistry({ skills: [source] }) } as CreationFoundationAgentContext);
  await instance.generateWorldview({ input: { ...input, templateIds: [source.id] }, signal: new AbortController().signal });
  const prompt = vi.mocked(chatCompletion).mock.calls[0][2].map(m => m.content).join("\n");
  expect(prompt).toContain("母本证据：人材按寿元分品，缴纳资粮。");
});
