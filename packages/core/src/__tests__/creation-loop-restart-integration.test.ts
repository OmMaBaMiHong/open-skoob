import { mkdtemp, rm } from "../state/book-fs.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, beforeEach} from "vitest";
import { CreationFoundationAgent } from "../agents/creation-foundation.js";
import {
  createFoundationHandlers,
  type CreationFoundationPort,
} from "../creation-loop/foundation-adapter.js";
import { createCyclePlanHandler } from "../creation-loop/cycle-plan-adapter.js";
import { createChapterWriteHandler } from "../creation-loop/chapter-write-adapter.js";
import { CreationCycleAgent } from "../agents/creation-cycle.js";
import type { PgWorkflowEventStore } from "../workflow/pg-event-store.js";
import { createIntentHandler } from "../creation-loop/intent-adapter.js";
import {
  CreationLoopService,
  createCreationLoopExecutors,
  type CreationLoopStepHandlers,
} from "../creation-loop/service.js";
import type { LLMClient } from "../llm/provider.js";
import * as llmProvider from "../llm/provider.js";
import { createSkillRegistry } from "../skills/registry.js";
import { ArtifactStore } from "../workflow/artifact-store.js";
import { __setS3ForTest } from "../db/source-store.js";
import { fakeS3 } from "./helpers/fake-s3.js";
import { registerSimulationHooks, unregisterSimulationHooks } from "../creation-loop/simulation-hooks-registry.js";
import { createPgTestStore, hasTestDatabase, type PgTestStore } from "./helpers/pg-store.js";
import { WorkflowHarness } from "../workflow/harness.js";

/*
 * 工作流 id 每次跑都换：产物现在存在**共享的**对象存储里，不再是每个用例一个
 * 临时目录。id 写死的话上一轮留下的产物会跟这一轮撞——
 * "already exists with different content"，而看起来像是不可变保护误伤。
 */
let WF_ID = "";
beforeEach(() => {
  __setS3ForTest(fakeS3() as never); WF_ID = `test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; });


const roots: string[] = [];

const TEST_CLIENT: LLMClient = {
  provider: "openai",
  apiFormat: "chat",
  stream: false,
  defaults: {
    temperature: 0.7,
    maxTokens: 8_192,
    thinkingBudget: 0,
    extra: {},
  },
};

const TEST_SKILLS = createSkillRegistry({
  skills: [{
    id: "template@1",
    name: "失忆悬疑模板",
    description: "用信息缺口推动调查。",
    whenToUse: "设计长篇悬疑基础设定时。",
    triggers: [],
    sessionKinds: ["longform"],
    promptPacks: [],
    toolHints: [],
    contextNeeds: [],
    body: "每卷揭示一层被制度化的遗忘机制。",
    source: "project",
  }],
});

function notBilledUsage(promptTokens: number, completionTokens: number) {
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    cost: { status: "not_billed" as const, reason: "test_fixture" },
  };
}

function makeHandlers(
  eventStore: PgWorkflowEventStore,
  projectRoot: string,
): { readonly service: CreationLoopService; readonly planner: CreationCycleAgent } {
  const foundation: CreationFoundationPort = new CreationFoundationAgent({
    client: TEST_CLIENT,
    model: "test-model",
    projectRoot,
    skills: TEST_SKILLS,
  });
  const planner = new CreationCycleAgent({
    client: TEST_CLIENT,
    model: "test-model",
    projectRoot,
  });
  const handlers: CreationLoopStepHandlers = {
    intent: createIntentHandler(),
    ...createFoundationHandlers(foundation),
    ...createCyclePlanHandler(planner),
    ...createChapterWriteHandler(planner),
  };
  const harness = new WorkflowHarness({
    eventStore,
    artifactStore: new ArtifactStore(join(projectRoot, ".skoob", "workflow-artifacts")),
    executors: createCreationLoopExecutors(eventStore, handlers),
  });
  return { service: new CreationLoopService(harness), planner };
}

const stores: PgTestStore[] = [];

// 事件存储在 Postgres：这个用例测的正是「进程重启后接得上」——
// 重启语义就是在同一个库上重新开一个 store。
describe.runIf(hasTestDatabase)("Creation Loop restart integration", () => {
  afterEach(async () => {
  __setS3ForTest(null);
    vi.restoreAllMocks();
    unregisterSimulationHooks("book-1");
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
    await Promise.all(stores.splice(0).map((s) => s.cleanup()));
  });

  it.each(["fast", "simulate"] as const)("%s preserves confirmed foundations and resumes current-volume planning after restart", async (strategy) => {
    // 统一体系B1/B2:大纲/卷纲前置仿真 hooks 必须注册(非 fast 策略)。
    const preOutlineSimulation = vi.fn(async () => "仿真素材:记忆税冲突升级");
    const preVolumeSimulation = vi.fn(async () => "仿真素材:卷一人物立场演化");
    registerSimulationHooks("book-1", { preOutlineSimulation, preVolumeSimulation, postStepSimulation: async () => {} });
    const root = await mkdtemp(join(tmpdir(), "skoob-creation-loop-restart-"));
    roots.push(root);
    const chat = vi.spyOn(llmProvider, "chatCompletion")
      .mockResolvedValueOnce({
        content: JSON.stringify({
          storyFrame: "雨城以记忆缴税。",
          bookRules: "缴纳的记忆不可恢复。",
          // 世界观产出必须自带智能体卡——缺卡这一步不算完成(会触发补产调用)。
          roles: [{
            tier: "major", name: "林簿", type: "protagonist",
            persona: "克制的记账人，情绪藏在流程里。", appearance: "瘦高，袖口磨白。",
            bio: "雨城记账人，拒绝遗忘。", goal: "找回自己的名字。",
            conflict: "城市制度要求遗忘才能安居。", abilities: "过目不忘的记忆术。",
            relationships: "与档案局稽查员互相试探。", growth: "从守规记账到主动撕毁账册。",
            plot_weight: 99,
          }],
        }),
        usage: notBilledUsage(100, 200),
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          candidates: [
            { title: "雨城失忆录", reason: "直扣题材", corePromise: "记忆为税" },
            { title: "失忆税", reason: "概念直给", corePromise: "缴记忆换安居" },
          ],
          selectedTitle: "雨城失忆录",
          synopsis: "记账人寻找被城市收走的姓名。",
        }),
        usage: notBilledUsage(100, 100),
      })
      .mockImplementation(async (_client, _model, messages, options) => {
        const requestId = options?.requestId ?? "";
        const json = (output: unknown) => ({ content: JSON.stringify(output), usage: notBilledUsage(100, 200) });
        if (requestId.endsWith(":summary")) return json({
          storyOverview: "林簿调查记忆税账本，找回被城市收走的姓名。",
          bigCycles: [{ title: "失名", goal: "揭穿记忆税账本", chapterRange: "1-1" }],
          pendingHooks: ["主角被抹去的童年记录。"],
          entities: [{ name: "林簿", description: "拒绝遗忘的雨城记账人", type: "Character" }],
        });
        if (requestId.endsWith(":initial")) return json({ smallCycles: [{ title: "查账", goal: "核验童年记录", chapterCount: 1 }],
          chapters: [{ chapter_num: 1, title: "账本", summary: "林簿核验记忆税账本，确认自己的童年也在征税名单中。" }] });
        if (requestId.endsWith(":structure")) return json({ smallCycles: [{ title: "查账", goal: "核验童年记录", chapterCount: 1 }] });
        if (requestId.endsWith(":B1-S1")) return json({ chapters: [{ chapter_num: 1, title: "账本", summary: "林簿核验记忆税账本，确认自己的童年也在征税名单中。" }] });
        if (requestId.endsWith(":character:林簿")) return json({
          roles: [{
            tier: "major",
            name: "林簿",
            type: "protagonist",
            persona: "克制的记账人，情绪藏在流程里。",
            appearance: "瘦高，袖口磨白。",
            bio: "雨城记账人，拒绝遗忘。",
            goal: "找回自己的名字。",
            conflict: "城市制度要求遗忘才能安居。",
            abilities: "过目不忘的记忆术。",
            relationships: "与档案局稽查员互相试探。",
            growth: "从守规记账到主动撕毁账册。",
            plot_weight: 99,
          }],
        });
        if (requestId.includes(":outline:")) throw new Error(`Unexpected outline fixture request: ${requestId}`);
        throw new Error(`Unexpected generation request: ${requestId}`);
      });

    const pg = await createPgTestStore("loop-restart");
    stores.push(pg);
    const firstStore = pg.store;
    const first = makeHandlers(firstStore, root).service;
    await first.start({
      loopId: `${WF_ID}-loop-1`,
      bookId: "book-1",
      platform: "qidian",
      language: "zh",
      inspiration: "暴雨中出现一座以记忆缴税的城市",
      genreId: "weird-mystery",
      style: "克制、冷峻",
      templateIds: ["template@1"],
      targetChapters: 1,
      chapterWordCount: 2_400,
      approvalPolicy: "review",
      strategy,
      intentCard: {
        title: "雨城失忆录",
        instruction: "暴雨中出现一座以记忆缴税的城市",
      },
    });

    // 六步编排:intent 审核 → worldview 审核 → title_synopsis 审核
    // → outline 审核 → chapter_plan → chapter_write。重启点放在大纲审核门。
    await first.runNext(`${WF_ID}-loop-1`);
    await first.review(`${WF_ID}-loop-1`, "intent", { decision: "confirm" });
    await first.runNext(`${WF_ID}-loop-1`);
    await first.review(`${WF_ID}-loop-1`, "worldview", { decision: "confirm" });
    // 书名简介独立确认，再进入总纲。
    await first.runNext(`${WF_ID}-loop-1`);
    expect((await first.status(`${WF_ID}-loop-1`)).currentStepId).toBe("title_synopsis");
    await first.review(`${WF_ID}-loop-1`, "title_synopsis", { decision: "confirm" });
    await first.runNext(`${WF_ID}-loop-1`);
    expect(await first.status(`${WF_ID}-loop-1`)).toMatchObject({
      status: "awaiting_review",
      currentStepId: "outline",
    });
    // intent 不调 LLM；世界观、书名简介、总纲各一次。
    // 角色卡不再单独调一次：世界观产出自带 林簿 的卡，总纲补档按名字复用它
    // （generateCharacters 的 archiveEntity 复用分支），不重复花一次生成。
    expect(chat).toHaveBeenCalledTimes(3);
    const outlineRequestId = `${WF_ID}-loop-1:outline:1`;
    expect(chat.mock.calls.slice(2).map(call => call[3]?.requestId)).toEqual([
      `${outlineRequestId}:summary`,
    ]);
    expect(preOutlineSimulation).toHaveBeenCalledTimes(strategy === "fast" ? 0 : 1);
    expect(preVolumeSimulation).not.toHaveBeenCalled();
    await firstStore.close();

    const reopenedStore = pg.reopen();   // 同一个库重新连上 = 进程重启
    const reopenedRuntime = makeHandlers(reopenedStore, root);
    const planChapter = vi.spyOn(reopenedRuntime.planner, "generateCyclePlan"); // 只观测，仍执行当前卷目录生成。
    await reopenedRuntime.service.review(`${WF_ID}-loop-1`, "outline", { decision: "confirm" });
    await reopenedRuntime.service.runNext(`${WF_ID}-loop-1`);

    const restarted = await reopenedRuntime.service.status(`${WF_ID}-loop-1`);
    expect(planChapter).toHaveBeenCalledTimes(1);
    const upstream = planChapter.mock.calls[0][0];
    expect(upstream).toMatchObject({ input: { bookId: "book-1" }, activeChapterNum: 1 });
    expect(upstream.outline).toEqual(restarted.steps.find(step => step.id === "outline")?.output);
    expect(upstream.outline).toMatchObject({ planningLevel: "summary", storyOverview: "林簿调查记忆税账本，找回被城市收走的姓名。" });
    expect(upstream.outline).not.toHaveProperty("sections");
    expect(preOutlineSimulation).toHaveBeenCalledTimes(strategy === "fast" ? 0 : 1);
    expect(preVolumeSimulation).toHaveBeenCalledTimes(strategy === "fast" ? 0 : 1);
    const directory = restarted.steps.find(step => step.id === "chapter_plan-1")?.output as Record<string, unknown>;
    expect(directory).toMatchObject({ volumePlan: { volumeId: "B1" }, chapters: [{ chapter_num: 1, title: "账本" }], active_chapter: { scenes: [] } });
    expect(restarted).toMatchObject({
      status: "awaiting_review",
      currentStepId: "chapter_plan-1",
    });
    expect(restarted.steps.map(({ id, status, attempt }) => ({ id, status, attempt }))).toEqual([
      { id: "intent", status: "confirmed", attempt: 1 },
      { id: "worldview", status: "confirmed", attempt: 1 },
      { id: "title_synopsis", status: "confirmed", attempt: 1 },
      { id: "outline", status: "confirmed", attempt: 1 },
      { id: "chapter_plan-1", status: "awaiting_review", attempt: 1 },
      { id: "chapter_write-1", status: "pending", attempt: 0 },
      { id: "anchor", status: "pending", attempt: 0 },
    ]);
    // Restart schedules only the new volume structure and its first cycle directory.
    expect(chat).toHaveBeenCalledTimes(5);
    expect(chat.mock.calls.slice(3).map(call => call[3]?.requestId)).toEqual([
      `${WF_ID}-loop-1:chapter_plan-1:1:B1:structure`,
      `${WF_ID}-loop-1:chapter_plan-1:1:B1-S1`,
    ]);
    await reopenedStore.close();
  });
});
