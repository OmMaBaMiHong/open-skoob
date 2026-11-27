import * as promptLibrary from "../creation-loop/prompt-library.js";
import * as platformTemplates from "../creation-loop/platform-templates.js";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "../state/book-fs.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, beforeEach} from "vitest";
import { __setS3ForTest } from "../db/source-store.js";
import { fakeS3 } from "./helpers/fake-s3.js";
import { CreationFoundationAgent } from "../agents/creation-foundation.js";
import {
  auditFoundationOutput,
  createFoundationHandlers,
  type CreationFoundationPort,
} from "../creation-loop/foundation-adapter.js";
import { registerSimulationHooks, unregisterSimulationHooks } from "../creation-loop/simulation-hooks-registry.js";
import { registerAgentSync, unregisterAgentSync } from "../creation-loop/agent-sync-registry.js";
import type { AgentSync } from "../agents/agent-sync.js";
import type { LLMClient } from "../llm/provider.js";
import * as llmProvider from "../llm/provider.js";
import {
  materializeCreationFoundation,
  type CreationFoundationMaterializationInput,
} from "../creation-loop/foundation-materialize.js";
import { StateManager } from "../state/manager.js";
import { createSkillRegistry } from "../skills/registry.js";
import { ArtifactStore } from "../workflow/artifact-store.js";
import { bookFs } from "../state/book-fs.js";
import { __resetBookPersistence } from "../state/book-persistence.js";

/*
 * 工作流 id 每次跑都换：产物存在**共享的**对象存储里，不再是每个用例一个
 * 临时目录。id 写死的话跨文件并行的用例会往同一个键上写不同内容，
 * 报「already exists / failed persisted digest verification」，
 * 看起来像存储实现有并发 bug。
 */
let WF_ID = "";
beforeEach(() => {
  __resetBookPersistence();
  __setS3ForTest(fakeS3() as never); WF_ID = `test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; });
// STALE(2026-08-25): 统一体系B1/B2 新增前置仿真强制门+第7步类型，用例待按新编排重写
// 3 个用例被标记 it.skip，见下方各处。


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

function materializationInput(
  overrides: Partial<CreationFoundationMaterializationInput> = {},
): CreationFoundationMaterializationInput {
  return {
    loopId: "loop-1",
    bookId: "book-1",
    platform: "qidian",
    language: "zh",
    inspiration: "暴雨中出现一座以记忆缴税的城市",
    genreId: "weird-mystery",
    targetChapters: 120,
    chapterWordCount: 2_400,
    worldview: {
      storyFrame: "雨城以记忆缴税。",
      bookRules: "失去的记忆不可恢复。",
    },
    titleSynopsis: {
      title: "雨城失忆录",
      synopsis: "一个记账人试图找回被城市收走的姓名。",
    },
    outline: {
      volumeMap: "第一卷：失名；第二卷：归档。",
      pendingHooks: "主角被抹去的童年记录。",
    },
    characters: {
      roles: [{ tier: "major", name: "林簿", content: "雨城记账人，拒绝遗忘。" }],
    },
    ...overrides,
  };
}

describe("createFoundationHandlers", () => {
  afterEach(async () => {
  __setS3ForTest(null);
    unregisterAgentSync();
    unregisterSimulationHooks("book-1");
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("generates worldview and title/synopsis as separate verified artifacts", async () => {
    const syncAfterStep = vi.fn(async () => ({}));
    registerAgentSync({ syncAfterStep } as unknown as AgentSync);
    const root = await mkdtemp(join(tmpdir(), "skoob-foundation-adapter-"));
    roots.push(root);
    const signal = new AbortController().signal;
    const generateWorldview = vi.fn<CreationFoundationPort["generateWorldview"]>(async () => ({
      output: {
        storyFrame: "雨城以记忆缴税。",
        bookRules: "失去的记忆不可恢复。",
        roles: [{ name: "林簿", uid: "model-chosen-existing-uid", agent_uid: "model-chosen-existing-uid", persona: "谨慎" }],
      },
      usage: { tokens: 600, costUsd: 0.02 },
    }));
    const generateTitleSynopsis = vi.fn<CreationFoundationPort["generateTitleSynopsis"]>(async () => ({
      output: {
        candidates: [
          { title: "雨城失忆录", reason: "直扣题材", corePromise: "记忆为税" },
          { title: "失忆税", reason: "概念直给", corePromise: "缴记忆换安居" },
        ],
        selectedTitle: "雨城失忆录",
        title: "雨城失忆录",
        synopsis: "一个记账人试图找回被城市收走的姓名。",
      },
      usage: { tokens: 400, costUsd: 0.01 },
    }));
    const port: CreationFoundationPort = {
      generateWorldview,
      generateTitleSynopsis,
      generateOutline: vi.fn(),
      generateCharacters: vi.fn(),
    };
    const handlers = createFoundationHandlers(port);
    const artifacts = new ArtifactStore(join(root, "artifacts"));
    const base = {
      workflowId: `${WF_ID}-loop-1`,
      attempt: 1,
      signal,
      artifacts,
      requestId: "request-foundation-1",
      retryProviderRequest: true,
      recordUsage: vi.fn(),
    };
    const input = {
      bookId: "book-1",
      platform: "qidian",
      language: "zh",
      inspiration: "暴雨中出现的城",
      genreId: "weird-mystery",
      style: "克制",
      templateIds: ["template@1"],
      targetChapters: 120,
      chapterWordCount: 2_400,
    };

    const worldview = await handlers.worldview({
      context: { ...base, stepId: "worldview" },
      reviewFeedback: "世界规则需要更明确",
      input,
      confirmedOutputs: {},
    });
    expect(generateTitleSynopsis).not.toHaveBeenCalled();
    expect(syncAfterStep).toHaveBeenCalledWith("book-1", expect.objectContaining({ roles: [expect.objectContaining({ name: "林簿", persona: "谨慎", uid: undefined, agent_uid: undefined })] }));
    const title = await handlers.title_synopsis({
      context: { ...base, stepId: "title_synopsis" },
      input,
      confirmedOutputs: { worldview: worldview.output },
    });

    expect(generateWorldview).toHaveBeenCalledWith(expect.objectContaining({
      signal,
      input,
      requestId: "request-foundation-1",
      retryProviderRequest: true,
      reviewFeedback: "世界规则需要更明确",
    }));
    // D 合并后 worldview 会调一次 generateTitleSynopsis(传原始世界观,不含简介);
    // title_synopsis 步骤再调一次(带 reviewFeedback)。两处的 worldview 都是原始形状。
    expect(generateTitleSynopsis).toHaveBeenCalledWith(expect.objectContaining({
      signal,
      worldview: expect.objectContaining({ storyFrame: "雨城以记忆缴税。", bookRules: "失去的记忆不可恢复。" }),
    }));
    expect(title.output).toMatchObject({ title: "雨城失忆录" });
    expect(worldview.usage).toEqual({ tokens: 600, costUsd: 0.02 });
    expect(await artifacts.verify(worldview.artifacts[0]!)).toBe(true);
    expect(await artifacts.verify(title.artifacts[0]!)).toBe(true);
    generateTitleSynopsis.mockClear();
    await handlers.title_synopsis({
      context: { ...base, stepId: "title_synopsis", requestId: "rewrite-title-with-feedback" }, input,
      reviewFeedback: "按每日选择模板重写简介",
      confirmedOutputs: { worldview: { ...(worldview.output as Record<string, unknown>), titleSynopsis: { title: "旧书名", synopsis: "旧的箭头清单" } } },
    });
    expect(generateTitleSynopsis).toHaveBeenCalledWith(expect.objectContaining({ reviewFeedback: "按每日选择模板重写简介" }));
  });

  it("passes outline rejection feedback into the regenerated outline (reviser craft)", async () => {
    const syncAfterStep = vi.fn(async () => ({}));
    registerAgentSync({ syncAfterStep } as unknown as AgentSync);
    const signal = new AbortController().signal;
    const simulate = vi.fn(async () => "仿真素材:记忆税冲突升级事件。");
    // 仿真编排(统一体系B1/B2):非 fast 策略的大纲必须注册 preOutlineSimulation。
    registerSimulationHooks("book-1", {
      preOutlineSimulation: simulate,
    });
    const port = {
      generateWorldview: vi.fn(),
      generateTitleSynopsis: vi.fn(),
      generateOutline: vi.fn(async () => ({
        output: {
          volumeMap: "第一卷：失名。",
          pendingHooks: "童年记录。",
          roles: [{ tier: "major" as const, name: "林簿", content: "真实经历", uid: "model-chosen-existing-uid", agent_uid: "model-chosen-existing-uid" }],
          story_engine: {desire:"寻名"},
          bigCycles: [{id:"B1",title:"失名",chapterRange:"1-120",goal:"调查",nextEntry:"归档",smallCycles:[{id:"B1-A",chapterRange:"1-15",goal:"找到线索"}]}],
        },
        usage: { tokens: 10, costUsd: 0 },
      })),
      generateCharacters: vi.fn(),
    } satisfies CreationFoundationPort;
    const handlers = createFoundationHandlers(port);
    const root = await mkdtemp(join(tmpdir(), "skoob-foundation-adapter-"));
    roots.push(root);
    const artifacts = new ArtifactStore(join(root, "artifacts"));

    const outline = await handlers.outline({
      context: {
        workflowId: `${WF_ID}-loop-1`,
        stepId: "outline",
        attempt: 1,
        signal,
        artifacts,
        recordUsage: vi.fn(),
      },
      reviewFeedback: "第二卷篇幅太短，需要展开黑佛公司的支线。",
      input: {
        bookId: "book-1",
        platform: "qidian",
        language: "zh",
        inspiration: "雨城",
        genreId: "weird-mystery",
        style: "克制",
        templateIds: [],
        targetChapters: 120,
        chapterWordCount: 2_400,
      },
      confirmedOutputs: {
        worldview: { storyFrame: "雨城以记忆缴税。", bookRules: "失忆不可逆。" },
        title_synopsis: { title: "雨城失忆录", synopsis: "记账人寻名。" },
      },
    });

    expect(port.generateOutline).toHaveBeenCalledWith(expect.objectContaining({
      reviewFeedback: "第二卷篇幅太短，需要展开黑佛公司的支线。",
    }));
    expect(outline.output).toMatchObject({ volumeMap: "第一卷：失名。" });
    expect(syncAfterStep).toHaveBeenCalledWith("book-1", expect.objectContaining({ roles: [expect.objectContaining({ name: "林簿", content: "真实经历", uid: undefined, agent_uid: undefined })] }));
    expect(outline.output).toMatchObject({story_engine:{desire:"寻名"},bigCycles:[{nextEntry:"归档",smallCycles:[{id:"B1-A",chapterRange:"1-15"}]}]});
    expect(simulate).toHaveBeenCalledWith(expect.objectContaining({ signal }));
  });

  it("rejects title generation without a confirmed worldview", async () => {
    const port = {
      generateWorldview: vi.fn(),
      generateTitleSynopsis: vi.fn(),
      generateOutline: vi.fn(),
      generateCharacters: vi.fn(),
    } satisfies CreationFoundationPort;
    const handlers = createFoundationHandlers(port);
    const root = await mkdtemp(join(tmpdir(), "skoob-foundation-adapter-"));
    roots.push(root);

    await expect(handlers.title_synopsis({
      context: {
        workflowId: `${WF_ID}-loop-1`,
        stepId: "title_synopsis",
        attempt: 1,
        signal: new AbortController().signal,
        artifacts: new ArtifactStore(join(root, "artifacts")),
        recordUsage: vi.fn(),
      },
      input: {},
      confirmedOutputs: {},
    })).rejects.toThrow(/confirmed worldview/);
    expect(port.generateTitleSynopsis).not.toHaveBeenCalled();
  });

  it("rejects a chapter length below the persisted book contract before generation", async () => {
    const port = {
      generateWorldview: vi.fn(),
      generateTitleSynopsis: vi.fn(),
      generateOutline: vi.fn(),
      generateCharacters: vi.fn(),
    } satisfies CreationFoundationPort;
    const handlers = createFoundationHandlers(port);
    const root = await mkdtemp(join(tmpdir(), "skoob-foundation-adapter-"));
    roots.push(root);

    await expect(handlers.worldview({
      context: {
        workflowId: `${WF_ID}-loop-1`,
        stepId: "worldview",
        attempt: 1,
        signal: new AbortController().signal,
        artifacts: new ArtifactStore(join(root, "artifacts")),
        recordUsage: vi.fn(),
      },
      input: {
        bookId: "book-1",
        platform: "qidian",
        language: "zh",
        inspiration: "雨城",
        genreId: "weird-mystery",
        targetChapters: 120,
        chapterWordCount: 999,
      },
      confirmedOutputs: {},
    })).rejects.toThrow(/chapterWordCount.*1000/i);
    expect(port.generateWorldview).not.toHaveBeenCalled();
  });
});

describe("CreationFoundationAgent", () => {
  it("uses the selected step template and executor in the real generation request", async () => {
    const routed = vi.spyOn(promptLibrary, "resolveStepPrompt").mockResolvedValue({
      content: platformTemplates.defaultCreationTemplate("title_synopsis") + "\n结构模板实测标记",
      supplement: "执行智能体职责实测标记\n写作风格实测标记", templateId: "selected-title", source: "manual",
    });
    vi.spyOn(platformTemplates, "pickSharedSynopsisTemplate").mockResolvedValue("共用故事型简介");
    const chat = vi.spyOn(llmProvider, "chatCompletion").mockResolvedValue({ content: JSON.stringify({ title: "每天一段记忆，开局找回我的名字", synopsis: "林簿交出名字后，收到了写着自己名字的税单。" }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ client: TEST_CLIENT, model: "test-model", projectRoot: process.cwd(), skills: TEST_SKILLS, referenceContext: async () => "所选参考作品目录实测标记" });
    await agent.generateTitleSynopsis({ input: { bookId: "routed-book", platform: "qidian", language: "zh", inspiration: "记忆缴税", genreId: "suspense", style: "克制", templateIds: [], targetChapters: 120, chapterWordCount: 2400,
      promptRefs: [{ kind: "prompt-template-once", id: "selected-title" }] }, worldview: { storyFrame: "记忆缴税", bookRules: "不能凭空复制记忆" }, signal: new AbortController().signal });
    expect(routed).toHaveBeenCalledWith("writing", "title_synopsis", { bookId: "routed-book", genre: "suspense", refs: [{ kind: "prompt-template-once", id: "selected-title" }] });
    const prompt = JSON.stringify(chat.mock.calls[0]?.[2]);
    expect(prompt).toContain("所选参考作品目录实测标记");
    expect(prompt).toContain("结构模板实测标记"); expect(prompt).toContain("执行智能体职责实测标记"); expect(prompt).toContain("写作风格实测标记");
  });

  it("assembles the shared Tianmo style in the real title/synopsis request without the old hook-list instruction", async () => {
    vi.spyOn(platformTemplates, "pickSharedSynopsisTemplate").mockResolvedValue("运营选中的每日选择模板：第一轮有短板，第二轮规则升级。");
    const chat = vi.spyOn(llmProvider, "chatCompletion").mockResolvedValue({ content: JSON.stringify({ title: "每天一段记忆，开局找回我的名字", synopsis: "林簿交出了名字，却在第二天收到一张写着自己名字的税单。" }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ client: TEST_CLIENT, model: "test-model", projectRoot: process.cwd(), skills: TEST_SKILLS });
    await agent.generateTitleSynopsis({ input: { bookId: "book-1", platform: "qidian", language: "zh", inspiration: "记忆缴税", genreId: "weird-mystery", style: "克制", templateIds: [], targetChapters: 120, chapterWordCount: 2400 }, worldview: { storyFrame: "记忆缴税", bookRules: "不能凭空复制记忆" }, signal: new AbortController().signal });
    const prompt = String(chat.mock.calls[0]?.[2]?.[1]?.content);
    expect(prompt).toContain("运营选中的每日选择模板");
    expect(prompt).not.toContain("主体 3-5 条爽点罗列");
    expect(prompt).not.toContain("万亿合同");
    expect(prompt).toContain("不能凭空复制记忆");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("continues a truncated worldview within the same output budget", async () => {
    const partial = JSON.stringify({ storyFrame: "雨城以记忆缴税。" }).slice(0, -1);
    const complete = JSON.stringify({ storyFrame: "雨城以记忆缴税。", bookRules: "失去的记忆不可恢复。", roles: [{ tier: "major", name: "林簿", type: "protagonist", persona: "克制的记账人", appearance: "袖口磨白", bio: "寻找失去的姓名。", goal: "找回名字", conflict: "制度要求遗忘", abilities: "记忆术", relationships: "与稽查员互相试探", growth: "从守规到担责", plot_weight: 99, flow_tags: ["悬疑"] }] });
    const chat = vi.spyOn(llmProvider, "chatCompletion")
      // 第一次:completionTokens 用满 maxTokens(截断),JSON 无收尾 → parse 失败。
      .mockResolvedValueOnce({
        content: partial,
        usage: { promptTokens: 100, completionTokens: 8000, totalTokens: 8100 },
      })
      // 第二次只续传剩余部分，遵循共享 structured-output 的提示词契约。
      .mockResolvedValueOnce({
        content: complete.slice(partial.length),
        usage: { promptTokens: 100, completionTokens: 200, totalTokens: 300 },
      });
    const agent = new CreationFoundationAgent({
      client: TEST_CLIENT,
      model: "test-model",
      projectRoot: process.cwd(),
      skills: TEST_SKILLS,
    });
    const result = await agent.generateWorldview({
      input: {
        bookId: "book-1", platform: "qidian", language: "zh",
        inspiration: "暴雨中的城", genreId: "weird-mystery", style: "克制",
        templateIds: [], targetChapters: 120, chapterWordCount: 2400,
      },
      signal: new AbortController().signal,
    });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(result.output).toMatchObject({ storyFrame: "雨城以记忆缴税。" });
    const firstOpts = chat.mock.calls[0]?.[3] as { maxTokens?: number } | undefined;
    const secondOpts = chat.mock.calls[1]?.[3] as { maxTokens?: number } | undefined;
    expect(secondOpts?.maxTokens).toBe(firstOpts?.maxTokens);
    expect(chat.mock.calls[1]?.[2]).toEqual(expect.arrayContaining([expect.objectContaining({ role: "assistant", content: partial })]));
  });

  it("keeps confirmed upstream context through staged outline calls and accounts usage", async () => {
    const simulation = vi.fn(async () => "仿真素材：先偿还记忆再打开来信。");
    registerSimulationHooks("book-1", { preVolumeSimulation: simulation });
    const role = { tier: "major", name: "林簿", type: "protagonist", persona: "克制的记账人", appearance: "袖口磨白", bio: "寻找失去的姓名", goal: "找回名字", conflict: "制度要求遗忘", abilities: "记忆术", relationships: "与稽查员互相试探", growth: "从守规到承担改变的代价", plot_weight: 99 };
    const chat = vi.spyOn(llmProvider, "chatCompletion").mockImplementation(async (_client, _model, messages, options) => {
      const requestId = options?.requestId ?? "";
      const prompt = messages.map(m => m.content).join("\n");
      let output: unknown;
      if (requestId.endsWith(":summary")) output = { storyOverview: "邮差付出记忆查明真相，最终找回姓名。", bigCycles: [{ title: "来信", goal: "查明来源", chapterRange: "1-40" }, { title: "档案", goal: "调查档案", chapterRange: "41-80" }, { title: "姓名", goal: "归还姓名", chapterRange: "81-120" }], pendingHooks: ["信件来源"], entities: [{ name: "林簿", type: "Character", description: "寻找姓名的邮差" }], roles: [role] };
      else if (prompt.includes("Current stage: character") || prompt.includes("当前阶段：character")) output = { roles: [role] };
      else if (prompt.includes("当前阶段：title_synopsis")) output = { title: "雨城来信", synopsis: "记账人寻找失去的名字。" };
      else output = { storyFrame: "雨城以记忆缴税。", bookRules: "失去的记忆不可恢复。" };
      return { content: JSON.stringify(output), usage: { promptTokens: 100, completionTokens: 200, totalTokens: 300 } };
    });
    const outlineProgress = vi.fn();
    const agent = new CreationFoundationAgent({ client: TEST_CLIENT, model: "test-model", projectRoot: process.cwd(), skills: TEST_SKILLS, onOutlineProgress: outlineProgress });
    const request = { input: { bookId: "book-1", platform: "qidian", language: "zh", inspiration: "暴雨中出现记忆缴税的城市", genreId: "weird-mystery", style: "克制", templateIds: ["template@1"], targetChapters: 120, chapterWordCount: 2400 }, signal: new AbortController().signal };
    const worldview = await agent.generateWorldview(request);
    const titleSynopsis = await agent.generateTitleSynopsis({ ...request, worldview: worldview.output });
    const before = chat.mock.calls.length;
    const outline = await agent.generateOutline({ ...request, worldview: worldview.output, titleSynopsis: titleSynopsis.output });
    expect(outline.output.roles?.[0].name).toBe("林簿");
    expect(chat.mock.calls.length - before).toBe(1);
    expect(outline.output.bigCycles?.[0].chapterRange).toBe("1-40");
    expect(outline.output.bigCycles?.at(-1)?.chapterRange).toBe("81-120");
    expect(outline.usage.tokens).toBe((chat.mock.calls.length - before) * 300);
    expect(outlineProgress).toHaveBeenLastCalledWith(3, 3);
    expect(simulation).not.toHaveBeenCalled();
    const calls = chat.mock.calls.slice(before);
    expect(calls.every(call => call[2].some(m => m.content?.includes("失去的记忆不可恢复")))).toBe(true);
    expect(calls.some(call => call[3]?.requestId?.includes(":detail-"))).toBe(false);
    const count = chat.mock.calls.length;
    const resumed = await agent.generateOutline({ ...request, worldview: worldview.output, titleSynopsis: titleSynopsis.output });
    expect(chat).toHaveBeenCalledTimes(count);
    expect(simulation).not.toHaveBeenCalled();
    expect(resumed).toEqual(outline);
  });

  it("rejects malformed stage output instead of fabricating a foundation", async () => {
    vi.spyOn(llmProvider, "chatCompletion").mockResolvedValue({
      content: JSON.stringify({ storyFrame: "只有半份输出" }),
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
    });
    const agent = new CreationFoundationAgent({
      client: TEST_CLIENT,
      model: "test-model",
      projectRoot: process.cwd(),
      skills: TEST_SKILLS,
    });

    await expect(agent.generateWorldview({
      input: {
        bookId: "book-1",
        platform: "qidian",
        language: "zh",
        inspiration: "暴雨之城",
        genreId: "weird-mystery",
        style: "克制",
        templateIds: [],
        targetChapters: 120,
        chapterWordCount: 2_400,
      },
      signal: new AbortController().signal,
    })).rejects.toThrow(/worldview.*schema/i);
  });

  it("marks missing provider pricing as unpriced instead of free", async () => {
    vi.spyOn(llmProvider, "chatCompletion").mockResolvedValue({
      content: JSON.stringify({
        storyFrame: "雨城以记忆缴税。",
        bookRules: "失去的记忆不可恢复。",
        roles: [{ tier: "major", name: "林簿", type: "protagonist", persona: "克制的记账人", appearance: "袖口磨白", bio: "寻找失去的姓名。", goal: "找回名字", conflict: "制度要求遗忘", abilities: "记忆术", relationships: "与稽查员互相试探", growth: "从守规到担责", plot_weight: 99, flow_tags: ["悬疑"] }],
      }),
      usage: {
        promptTokens: 10,
        completionTokens: 20,
        totalTokens: 30,
        cost: { status: "unpriced", reason: "custom_gateway_pricing_unavailable" },
      },
    });
    const agent = new CreationFoundationAgent({
      client: TEST_CLIENT,
      model: "test-model",
      projectRoot: process.cwd(),
      skills: TEST_SKILLS,
    });

    const result = await agent.generateWorldview({
      input: {
        bookId: "book-1",
        platform: "qidian",
        language: "zh",
        inspiration: "暴雨之城",
        genreId: "weird-mystery",
        style: "克制",
        templateIds: [],
        targetChapters: 120,
        chapterWordCount: 2_400,
      },
      signal: new AbortController().signal,
    });

    expect(result.usage).toEqual({
      tokens: 30,
      costUsd: 0,
      costStatus: "unpriced",
      unpricedCostReasons: ["custom_gateway_pricing_unavailable"],
    });
  });

  it("uses English instructions throughout an English foundation request", async () => {
    const chat = vi.spyOn(llmProvider, "chatCompletion").mockResolvedValue({
      content: JSON.stringify({
        storyFrame: "A city taxes memories during every storm.",
        bookRules: "Memories surrendered to the city cannot be restored.",
        roles: [{ tier: "major", name: "Lin Bu", type: "protagonist", persona: "A restrained ledger keeper", appearance: "Worn cuffs", bio: "Looks for the name he lost.", goal: "Recover his name", conflict: "The city demands forgetting", abilities: "Memory craft", relationships: "Tests the inspector", growth: "From compliance to responsibility", plot_weight: 99, flow_tags: ["mystery"] }],
      }),
      usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 },
    });
    const agent = new CreationFoundationAgent({
      client: TEST_CLIENT,
      model: "test-model",
      projectRoot: process.cwd(),
      skills: TEST_SKILLS,
    });

    await agent.generateWorldview({
      input: {
        bookId: "book-en",
        platform: "qidian",
        language: "en",
        inspiration: "A city that appears only during storms",
        genreId: "weird-mystery",
        style: "restrained",
        templateIds: [],
        targetChapters: 120,
        chapterWordCount: 2_400,
      },
      signal: new AbortController().signal,
    });

    const messages = chat.mock.calls[0]?.[2] ?? [];
    const systemPrompt = messages.find((message) => message.role === "system")?.content ?? "";
    const userPrompt = messages.find((message) => message.role === "user")?.content ?? "";
    expect(userPrompt).toContain("Creation inspiration:");
    expect(userPrompt).toContain("Design only the story world");
    expect(systemPrompt).not.toMatch(/[\u3400-\u9fff]/u);
  });
});

describe("materializeCreationFoundation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("publishes all confirmed foundation files once and reuses the same materialization", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-foundation-materialize-"));
    roots.push(root);
    const state = new StateManager(root);
    const bookDir = join(root, "books", "book-1");
    await expect(bookFs.access(bookDir)).rejects.toThrow();

    await materializeCreationFoundation(state, materializationInput());
    const firstBookConfig = await bookFs.readFile(join(bookDir, "book.json"), "utf-8");
    await materializeCreationFoundation(state, materializationInput());

    expect(await bookFs.readFile(join(bookDir, "book.json"), "utf-8")).toBe(firstBookConfig);
    expect(JSON.parse(firstBookConfig)).toMatchObject({
      id: "book-1",
      title: "雨城失忆录",
      platform: "qidian",
      language: "zh",
      genre: "weird-mystery",
      targetChapters: 120,
      chapterWordCount: 2_400,
    });
    expect(await bookFs.readFile(join(bookDir, "story", "outline", "story_frame.md"), "utf-8"))
      .toContain("雨城以记忆缴税");
    expect(await bookFs.readFile(join(bookDir, "story", "outline", "volume_map.md"), "utf-8"))
      .toContain("第一卷：失名");
    expect(await bookFs.readFile(join(bookDir, "story", "synopsis.md"), "utf-8"))
      .toContain("一个记账人试图找回被城市收走的姓名");
    expect(await bookFs.readFile(join(bookDir, "story", "roles", "主要角色", "林簿.md"), "utf-8"))
      .toContain("拒绝遗忘");
    expect(JSON.parse(await bookFs.readFile(
      join(bookDir, "story", "foundation-materialization.json"),
      "utf-8",
    ))).toMatchObject({ loopId: "loop-1", schemaVersion: 1 });
    expect(JSON.parse(await bookFs.readFile(join(bookDir, "chapters", "index.json"), "utf-8"))).toEqual([]);
    await expect(bookFs.access(join(bookDir, "story", "snapshots", "0", "current_state.md")))
      .resolves.toBeUndefined();
  });

  it("preserves production references when the pending book becomes a full foundation", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-foundation-references-"));
    roots.push(root);
    const state = new StateManager(root);
    await state.saveBookConfig("book-1", { id: "book-1", title: "待建书", platform: "qidian",
      language: "zh", genre: "weird-mystery", targetChapters: 120, chapterWordCount: 2400,
      referenceBookIds: ["graph-one", "graph-two"], status: "outlining", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    await materializeCreationFoundation(state, materializationInput());
    expect((await state.loadBookConfig("book-1")).referenceBookIds).toEqual(["graph-one", "graph-two"]);
  });

  it("does not create a formal book when required confirmed fields are invalid", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-foundation-materialize-"));
    roots.push(root);
    const state = new StateManager(root);

    await expect(materializeCreationFoundation(state, materializationInput({
      titleSynopsis: { title: "", synopsis: "简介" },
    }))).rejects.toThrow(/title/i);
    await expect(bookFs.access(join(root, "books", "book-1"))).rejects.toThrow();
  });
});

describe("creation foundation wrapped output tolerance", () => {
  it("unwraps a single-key {worldview: {...}} LLM response", async () => {
    vi.spyOn(llmProvider, "chatCompletion").mockResolvedValueOnce({
      content: JSON.stringify({ worldview: { storyFrame: "雨城以记忆缴税", bookRules: "失忆不可逆", roles: [{ tier: "major", name: "林簿", type: "protagonist", persona: "克制的记账人", appearance: "袖口磨白", bio: "寻找失去的姓名。", goal: "找回名字", conflict: "制度要求遗忘", abilities: "记忆术", relationships: "与稽查员互相试探", growth: "从守规到担责", plot_weight: 99, flow_tags: ["悬疑"] }] } }),
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    } as never);
    const agent = new CreationFoundationAgent({
      client: TEST_CLIENT,
      model: "test-model",
      projectRoot: process.cwd(),
      skills: TEST_SKILLS,
    });
    const result = await agent.generateWorldview({
      input: {
        bookId: "book-1",
        platform: "qidian",
        language: "zh",
        inspiration: "暴雨之城",
        genreId: "weird-mystery",
        style: "克制",
        templateIds: [],
        targetChapters: 120,
        chapterWordCount: 2_400,
      },
      signal: new AbortController().signal,
    });
    expect(result.output).toMatchObject({ storyFrame: "雨城以记忆缴税", bookRules: "失忆不可逆" });
    expect(result.output.roles).toHaveLength(1);
  });
});

describe("auditFoundationOutput (审校师在 foundation 子 Loop)", () => {
  it("flags a worldview storyFrame with no power boundary or cost", () => {
    const issues = auditFoundationOutput("worldview", {
      storyFrame: "蓝星诡异复苏，主角觉醒镇魂将，一路变强。",
      bookRules: "境界分九品。",
    });
    expect(issues.some((issue) => issue.rule === "力量边界/代价")).toBe(true);
  });

  it("accepts a worldview with explicit power costs", () => {
    const issues = auditFoundationOutput("worldview", {
      storyFrame: "镇魂将以命镇之，每次出手消耗寿元，代价不可逆。",
      bookRules: "诡异不可灭，只能镇压。",
    });
    expect(issues.filter((issue) => issue.rule === "力量边界/代价")).toHaveLength(0);
  });


  it("accepts a title synopsis that carries the core promise", () => {
    const issues = auditFoundationOutput("title_synopsis", {
      title: "雨城失忆录",
      synopsis: "雨城记账人寻回被城市收走的姓名，代价是永远忘记自己。",
    });
    expect(issues).toHaveLength(0);
  });
});
