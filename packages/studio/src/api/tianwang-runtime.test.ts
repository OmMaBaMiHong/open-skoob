import { mkdtemp, rm } from "node:fs/promises";
// 书稿夹具写进真相源（门面），与服务端读写同一处（2026-09-24 统一真相源）。
import { mkdir, writeFile } from "@skoob/core";
import { bookFs as seedBookFs } from "@skoob/core";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, beforeEach} from "vitest";
import { __setS3ForTest } from "@skoob/core/db";
import { fakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";
import {
  ProjectConfigSchema,
  buildCreationLoopPlan,
  ingestTianwangSource,
  type CreationFoundationPort,
  type ProjectConfig,
  type TianwangWorkflowAgentFactory,
} from "@skoob/core";
import type { TianwangEmbedder } from "@skoob/tianwang";
import type { TianwangRetrievalOverrides } from "@skoob/tianwang";
import { createStudioTianwangRuntime } from "./tianwang-runtime.js";
import { currentIdentity, runAsUser } from "./auth-context.js";
import { registerSimulationHooks, setIntentReviser } from "@skoob/core";
import {
  createPgTestStore, hasTestDatabase, type PgTestStore,
} from "./test-helpers/pg-store.js";

/*
 * 索引工作流 id 每次跑都换：产物存在共享的对象存储里，不再是每个用例一个
 * 临时目录。id 写死会跟上一轮的产物撞——「already exists with different
 * content」，看起来像不可变保护误伤。
 */
let WF_ID = "";
beforeEach(() => {
  __setS3ForTest(fakeS3() as never); WF_ID = `wf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`; });

// The index workflow executor and retrieval stack value-import the hybrid engine,
// which eagerly loads `@xenova/transformers` → `sharp`; its native binding is
// absent when dependencies are installed with --ignore-scripts. These tests
// always inject fake embedders/chunk stores and never call the real pipelines.
vi.mock("@xenova/transformers", () => ({
  pipeline: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  },
  AutoTokenizer: { from_pretrained: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  } },
  AutoModelForSequenceClassification: { from_pretrained: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  } },
}));

const roots: string[] = [];
const NOW = "2026-07-26T00:00:00.000Z";

const stores: PgTestStore[] = [];

/**
 * 每个用例一个独立 schema，用例内所有 runtime 共用它。
 *
 * 独立：工作流 id 在用例里是写死的，共用一个库会互相撞。
 * 共用：不少用例会构造两次 runtime 来模拟「进程重启」——那必须连回
 * 同一个库，否则验的就成了「每次都是新库」，什么都验不到。
 */
let currentStore: PgTestStore | undefined;
async function freshStore() {
  currentStore ??= await createPgTestStore("studio-runtime");
  stores.push(currentStore);
  return currentStore.store;
}

afterEach(async () => {
  __setS3ForTest(null);
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  currentStore = undefined;
  await Promise.all([...new Set(stores.splice(0))].map((s) => s.cleanup()));
});

// 事件日志在 Postgres。
/**
 * 七步的 outline 步骤在非 fast 策略下**要求**注册仿真 hooks
 * （`foundation-adapter.ts:310` 直接抛错），生产环境由 server 注入。
 *
 * 这两条用例测的是写作策略透传与评审恢复，不测仿真本身，所以注册最小桩。
 *
 * 之所以以前没人发现缺这一步：整个 describe 块因为拿不到 Postgres 而被
 * `describe.runIf(hasTestDatabase)` 跳过了——15 条用例一条没跑，输出还是全绿。
 */
function stubSimulationHooks(bookId: string): void {
  registerSimulationHooks(bookId, {
    preOutlineSimulation: async () => "（仿真桩）冲突素材",
    preVolumeSimulation: async () => "（仿真桩）卷纲素材",
    postStepSimulation: async () => "（仿真桩）步骤后校验",
    preChapterSimulation: async () => "（仿真桩）场景预演",
  });
}


/**
 * 拆书专家团的最小桩。
 *
 * 发布步有「专家团不能为空」的门禁（2026-08-29 加，因为那次 1440 章拆完
 * 专家团是 0 而工作流照样 succeeded）。用例里没有真实模型，
 * 不注入桩的话所有拆书用例都会卡在这道门禁上——测的就成了门禁本身。
 */
function stubAgentCards(): NonNullable<
  Parameters<typeof createStudioTianwangRuntime>[0]["agentCardFactory"]
> {
  return async (_bookId, entity) => ({
    ok: true as const,
    card: {
      tier: "major" as const, name: entity.name, type: "protagonist" as const,
      persona: `${entity.name}人设（桩）`, appearance: "外貌（桩）",
      bio: `${entity.name}简介（桩）。`, goal: "目标（桩）", conflict: "冲突（桩）",
      abilities: "能力（桩）", relationships: "关系（桩）", growth: "成长（桩）",
      plot_weight: 90, flow_tags: ["桩"],
    },
    usage: { tokens: 0, costUsd: 0 },
  });
}

describe.runIf(hasTestDatabase)("Studio Tianwang runtime", () => {
  it("filters legacy nontransient failures without rewriting them and keeps manual resume available", async () => {
    const root = await seedBook();
    const store = await freshStore();
    const failed = [
      ["schema", "schema validation failed for chapter 503", 0],
      ["checkpoint", "Invalid outline checkpoint manifest.", 0],
      ["balance", "429 insufficient_quota", 0],
      ["auth", "401 unauthorized", 0],
      ["config", "MODEL_NOT_AVAILABLE", 0],
      ["transient", "LLM stream idle timeout after 120000ms", 0],
      ["exhausted", "503 Service Unavailable", 5],
      ["paused", "503 Service Unavailable", 0],
      ["cancelled", "503 Service Unavailable", 0],
    ] as const;
    for (const [id, error, resumes] of failed) {
      const plan = buildCreationLoopPlan({
        loopId: id, bookId: "book-1", platform: "qidian", language: "zh", inspiration: "旧城",
        genreId: "mystery", style: "克制", templateIds: [], targetChapters: 1, chapterWordCount: 2400,
        approvalPolicy: "review", strategy: "fast",
      });
      await store.append(id, 0, [{ type: "workflow.created", data: { plan } }]);
      for (let n = 0; n < resumes; n++) await store.append(id, await store.version(id), [{ type: "workflow.resumed", data: {} }]);
      await store.append(id, await store.version(id), [{ type: "step.failed", data: { stepId: "outline", error } }]);
      if (id === "paused" || id === "cancelled") await store.append(id, await store.version(id), [{ type: `workflow.${id}`, data: {} }]);
    }
    // Simulate old records with no cached projection and already-due retry timestamps.
    const pool = currentStore!.schema.pool;
    await pool.query("UPDATE workflow_streams SET next_run_at='2020-01-01', status=NULL");
    const before = (await pool.query("SELECT * FROM workflow_streams ORDER BY workflow_id")).rows;
    const runtime = await createStudioTianwangRuntime({
      eventStore: store, projectRoot: root, environment: {}, loadConfig: async () => projectConfig(),
      createFoundationPort: async () => fixtureFoundationPort([]),
    });
    const run = vi.fn(async (id: string) => {
      await store.append(id, await store.version(id), [{ type: "workflow.paused", data: {} }]);
      return runtime.readWorkflow(id);
    });
    runtime.setCreationLoopRunner(run);
    try {
      // A transient failure already resumed 3+ times waits for the user like a fatal one.
      expect(await runtime.listRunnableWorkflowIds()).toEqual(["transient"]);
      expect((await pool.query("SELECT * FROM workflow_streams ORDER BY workflow_id")).rows).toEqual(before);
      await runtime.tick();
      expect(run.mock.calls.map(([id]) => id).sort()).toEqual(["transient"]);
      for (const id of ["schema", "checkpoint", "balance", "auth", "config"]) {
        expect((await store.read(id)).filter(event => event.type === "workflow.resumed")).toHaveLength(0);
        expect(await runtime.readWorkflow(id)).toMatchObject({ status: "failed" });
      }
      expect((await store.read("exhausted")).filter(event => event.type === "workflow.resumed")).toHaveLength(5);
      expect(await runtime.readWorkflow("exhausted")).toMatchObject({ status: "failed" });
      await runtime.resume("checkpoint");
      await runtime.tick();
      expect(run.mock.calls.map(([id]) => id).sort()).toEqual(["checkpoint", "transient"]);
    } finally {
      await runtime.close();
    }
  });

  it.each(["fatal", "paused", "cancelled"] as const)("rechecks a queued transient failure before resuming after it becomes %s", async (nextState) => {
    const root = await seedBook();
    const store = await freshStore();
    const id = "queued-retry";
    const plan = buildCreationLoopPlan({
      loopId: id, bookId: "book-1", platform: "qidian", language: "zh", inspiration: "旧城",
      genreId: "mystery", style: "克制", templateIds: [], targetChapters: 1, chapterWordCount: 2400,
      approvalPolicy: "review", strategy: "fast",
    });
    await store.append(id, 0, [
      { type: "workflow.created", data: { plan } },
      { type: "step.failed", data: { stepId: "outline", error: "503 Service Unavailable" } },
    ]);
    const runtime = await createStudioTianwangRuntime({
      eventStore: store, projectRoot: root, environment: {}, loadConfig: async () => projectConfig(),
      createFoundationPort: async () => fixtureFoundationPort([]),
    });
    const run = vi.fn();
    runtime.setCreationLoopRunner(run);
    vi.spyOn(runtime, "listRunnableWorkflowIds").mockResolvedValueOnce([id]);
    const read = store.read.bind(store);
    const readSpy = vi.spyOn(store, "read");
    const snapshot = store.snapshot.bind(store);
    let checks = 0;
    vi.spyOn(store, "snapshot").mockImplementation(async (workflowId, options) => {
      if (workflowId === id && ++checks === 2) {
        await store.append(id, await store.version(id), [nextState === "fatal"
          ? { type: "step.failed", data: { stepId: "outline", error: "Invalid outline checkpoint manifest." } }
          : { type: `workflow.${nextState}`, data: {} }]);
      }
      return snapshot(workflowId, options);
    });
    try {
      await runtime.tick();
      expect(checks).toBe(2);
      expect(readSpy).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect((await read(id)).some(event => event.type === "workflow.resumed")).toBe(false);
      expect(await runtime.readWorkflow(id)).toMatchObject({ status: nextState === "fatal" ? "failed" : nextState });
    } finally {
      await runtime.close();
    }
  });

  it("reports Neo4j as unavailable when graph configuration is missing", async () => {
    const root = await seedBook();
    const runtime = await createStudioTianwangRuntime({
      eventStore: await freshStore(),
      agentCardFactory: stubAgentCards(),
      projectRoot: root,
      environment: {},
      now: () => new Date(NOW),
      loadConfig: async () => projectConfig(),
      pollIntervalMs: 10_000,
    });

    expect(runtime.knowledgeGraphStatus()).toEqual({
      status: "unavailable",
      reason: "not_configured",
      message: "Neo4j knowledge graph is not configured.",
    });
    await runtime.close();
  });

  it("initializes and closes the configured Neo4j graph store", async () => {
    const root = await seedBook();
    const graph = recordingKnowledgeGraphStore();
    const runtime = await createStudioTianwangRuntime({
      eventStore: await freshStore(),
      agentCardFactory: stubAgentCards(),
      projectRoot: root,
      knowledgeGraphStore: graph.store,
      now: () => new Date(NOW),
      loadConfig: async () => projectConfig(),
      pollIntervalMs: 10_000,
    });

    expect(runtime.knowledgeGraphStatus()).toEqual({ status: "available" });
    expect(graph.verifyConnectivity).toHaveBeenCalledOnce();
    expect(graph.initializeSchema).toHaveBeenCalledOnce();
    await runtime.close();
    expect(graph.close).toHaveBeenCalledOnce();
  });

  it("publishes the hybrid index through the durable workflow and restores it in a fresh process", async () => {
    const root = await seedBook();
    const calls: string[] = [];
    const create = async () => createStudioTianwangRuntime({
      eventStore: await freshStore(),
      agentCardFactory: stubAgentCards(),
      projectRoot: root,
      knowledgeGraphStore: recordingKnowledgeGraphStore().store,
      now: () => new Date(NOW),
      loadConfig: async () => projectConfig(),
      retrieval: fixtureRetrieval(calls),
      pollIntervalMs: 10_000,
    });

    const first = await create();
    const queued = await first.startNovelIndex({
      workflowId: `${WF_ID}-index-book-1`,
      bookId: "book-1",
    });
    expect(queued).toMatchObject({ workflowId: `${WF_ID}-index-book-1`, status: "queued" });
    await runUntilSettled(first, `${WF_ID}-index-book-1`);
    expect(await first.readWorkflow(`${WF_ID}-index-book-1`)).toMatchObject({ status: "succeeded" });
    await first.close();

    const reopened = await create();
    const projection = await reopened.readBookIndex("book-1");
    expect(projection).toMatchObject({
      index: { schemaVersion: 2, bookId: "book-1", title: "雨城失忆录", chapters: [expect.any(Object)] },
      workflow: { workflowId: `${WF_ID}-index-book-1`, status: "succeeded" },
    });
    expect(calls.length).toBeGreaterThan(0);
    await reopened.close();
  });

  it("classifies a standalone index workflow", async () => {
    const root = await seedBook();
    const runtime = await createStudioTianwangRuntime({
      eventStore: await freshStore(),
      agentCardFactory: stubAgentCards(),
      projectRoot: root,
      now: () => new Date(NOW),
      loadConfig: async () => projectConfig(),
      retrieval: fixtureRetrieval(),
      pollIntervalMs: 10_000,
    });

    await runtime.startNovelIndex({
      workflowId: `${WF_ID}-index-custom-threshold`,
      bookId: "book-1",
    });

    expect(await runUntilSettled(runtime, `${WF_ID}-index-custom-threshold`)).toMatchObject({
      status: "succeeded",
    });
    expect(await runtime.classifyWorkflow(`${WF_ID}-index-custom-threshold`)).toMatchObject({ kind: "novel-index" });
    await runtime.close();
  });
  it("restores the book owner's identity and pinned model before rebuilding creation executors", async () => {
    const root = await seedBook();
    const store = await freshStore();
    const first = await createStudioTianwangRuntime({
      eventStore: store, projectRoot: root, loadConfig: async () => projectConfig(),
      createFoundationPort: async () => fixtureFoundationPort([]),
    });
    await first.startCreationLoop({
      loopId: "loop-owner-restore", bookId: "new-owner-book", platform: "qidian", language: "zh",
      inspiration: "旧城修表人", genreId: "weird-mystery", style: "克制", templateIds: [],
      targetChapters: 1, chapterWordCount: 2400, approvalPolicy: "review",
      intentCard: { title: "旧城修表人", instruction: "寻找妹妹" },
    });
    await first.runNext("loop-owner-restore");
    await first.review("loop-owner-restore", "intent", { decision: "reject", feedback: "恢复后继续修改" });
    const seen: string[] = [];
    // 带意见重跑意图卡要调用改写（按书主身份计费）。
    setIntentReviser(async ({ previous, feedback }) => {
      expect(currentIdentity().userId).toBe("owner-alice");
      return { title: previous.title, instruction: `${previous.instruction}；${feedback}` };
    });
    const resolveCreationLLM = vi.fn(async (bookId: string) => {
      seen.push(`${bookId}:${currentIdentity().userId}`);
      return { client: {} as never, model: "book-pinned-model" };
    });
    const restored = await createStudioTianwangRuntime({
      eventStore: store, projectRoot: root, loadConfig: async () => projectConfig(),
      runAsBookOwner: async (bookId, run) => {
        expect(bookId).toBe("new-owner-book");
        return runAsUser("owner-alice", run);
      },
      resolveCreationLLM,
      createFoundationPort: async (config) => {
        expect(currentIdentity().userId).toBe("owner-alice");
        expect(config.llm.model).toBe("book-pinned-model");
        return fixtureFoundationPort([]);
      },
    });
    try {
      await restored.resume("loop-owner-restore");
      expect(await restored.runNext("loop-owner-restore")).toMatchObject({ status: "awaiting_review" });
      expect(seen).toEqual(["new-owner-book:owner-alice", "new-owner-book:owner-alice"]);
    } finally {
      setIntentReviser(null);
      await restored.close();
      await first.close();
    }
  });
  it("uses a distinct Harness lease owner per runtime instance", async () => {
    const root = await seedBook();
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    let duplicated: (() => void) | undefined;
    const began = new Promise<void>((resolve) => { started = resolve; });
    const duplicateBegan = new Promise<void>((resolve) => { duplicated = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const embedder: TianwangEmbedder = {
      modelId: "fixture",
      dimensions: 4,
      async embed(texts) {
        calls += 1;
        started?.();
        if (calls > 1) duplicated?.();
        await blocked;
        return texts.map(() => [0, 0, 0, 0]);
      },
    };
    const shared = await freshStore();
    const create = () => createStudioTianwangRuntime({
      eventStore: shared,
      agentCardFactory: stubAgentCards(),
      projectRoot: root,
      now: () => new Date(NOW),
      loadConfig: async () => projectConfig(),
      retrieval: { chunkStore: fixtureChunkStore(), embedder },
      pollIntervalMs: 10_000,
    });
    const first = await create();
    const second = await create();
    await first.startNovelIndex({ workflowId: `${WF_ID}-leased-index`, bookId: "book-1" });

    const firstRun = first.runNext(`${WF_ID}-leased-index`);
    await began;
    expect(await first.listRunnableWorkflowIds()).not.toContain(`${WF_ID}-leased-index`);
    const secondRun = second.runNext(`${WF_ID}-leased-index`).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    );
    await Promise.race([
      duplicateBegan,
      new Promise<void>((resolve) => setTimeout(resolve, 50)),
    ]);
    release?.();
    const [, secondResult] = await Promise.all([firstRun, secondRun]);

    expect(calls).toBe(1);
    expect(secondResult).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringMatching(/leased by another worker/i) }) });
    await Promise.all([first.close(), second.close()]);
  });

  it("runs a new-book Foundation step before the book directory is materialized", async () => {
    const root = await seedBook();
    const runtime = await createStudioTianwangRuntime({
      eventStore: await freshStore(),
      agentCardFactory: stubAgentCards(),
      projectRoot: root,
      now: () => new Date(NOW),
      loadConfig: async () => projectConfig(),
      pollIntervalMs: 10_000,
      async createFoundationPort() {
        return {
          async generateWorldview() {
            return { output: { storyFrame: "雨城以记忆缴税。", bookRules: "失忆不可逆。" }, usage: { tokens: 1, costUsd: 0.001 } };
          },
          async generateTitleSynopsis() { throw new Error("not reached"); },
          async generateOutline() { throw new Error("not reached"); },
          async generateCharacters() { throw new Error("not reached"); },
        };
      },
    });
    try {
    await runtime.startCreationLoop({
      loopId: "loop-new-book",
      bookId: "new-book",
      platform: "qidian",
      language: "zh",
      inspiration: "暴雨中出现的城",
      genreId: "weird-mystery",
      style: "克制",
      templateIds: [],
      targetChapters: 1,
      chapterWordCount: 2_400,
      approvalPolicy: "review",
      intentCard: { title: "雨城", instruction: "暴雨中出现的城" },
    });
    } catch (e) { console.log("START_ERR:", (e as Error).message); throw e; }

    const snapshot = await runtime.runNext("loop-new-book");

    expect(snapshot).toMatchObject({ status: "awaiting_review", currentStepId: "intent" });
    await runtime.close();
  });

  it("runs the tianyan pipeline before starting a Creation Loop and injects simDir/graphId", async () => {
    const root = await seedBook();
    const runInitialPipeline = vi.fn(async () => ({
      simDir: "/tmp/sim-fake",
      graphId: "graph-1",
      simulationId: "sim-1",
    }));
    const planCycle = vi.fn(async () => ({ ok: true }));
    const enhanceGraph = vi.fn(async () => undefined);
    let receivedWorldviewInput: Readonly<Record<string, unknown>> | undefined;
    const runtime = await createStudioTianwangRuntime({
      eventStore: await freshStore(),
      agentCardFactory: stubAgentCards(),
      projectRoot: root,
      now: () => new Date(NOW),
      loadConfig: async () => projectConfig(),
      pollIntervalMs: 10_000,
      tianyanPipeline: {
        runInitialPipeline,
        planCycle,
        enhanceGraph,
      },
      async createFoundationPort() {
        return {
          ...fixtureFoundationPort([]),
          async generateWorldview(request) {
            receivedWorldviewInput = request.input;
            return { output: { storyFrame: "w", bookRules: "r" }, usage: { tokens: 1, costUsd: 0 } };
          },
        };
      },
    });
    await runtime.startCreationLoop({
      loopId: "loop-tianyan",
      bookId: "brand-new-1",
      platform: "qidian",
      language: "zh",
      inspiration: "暴雨中出现的城",
      genreId: "weird-mystery",
      style: "克制",
      templateIds: [],
      targetChapters: 1,
      chapterWordCount: 2_400,
      approvalPolicy: "review",
      intentCard: { title: "雨城", instruction: "暴雨中出现的城" },
    });

    // 七步启动前先跑天衍流水线(seedText = inspiration)。
    expect(runInitialPipeline).toHaveBeenCalledWith({
      seedText: "暴雨中出现的城",
      requirement: "暴雨中出现的城",
    });
    // 执行 worldview 步骤时,input 已带 simDir/graphId。
    await runtime.runNext("loop-tianyan");
    await runtime.review("loop-tianyan", "intent", { decision: "confirm" });
    await runtime.runNext("loop-tianyan");
    expect(receivedWorldviewInput).toMatchObject({
      tianyanSimDir: "/tmp/sim-fake",
      tianyanGraphId: "graph-1",
    });
    await runtime.close();
  });

  it("falls back to direct creation when the tianyan pipeline fails", async () => {
    const root = await seedBook();
    let receivedWorldviewInput: Readonly<Record<string, unknown>> | undefined;
    const runtime = await createStudioTianwangRuntime({
      eventStore: await freshStore(),
      agentCardFactory: stubAgentCards(),
      projectRoot: root,
      now: () => new Date(NOW),
      loadConfig: async () => projectConfig(),
      pollIntervalMs: 10_000,
      tianyanPipeline: {
        runInitialPipeline: vi.fn(async () => {
          throw new Error("simulation unavailable");
        }),
        planCycle: vi.fn(),
        enhanceGraph: vi.fn(),
      },
      async createFoundationPort() {
        return {
          ...fixtureFoundationPort([]),
          async generateWorldview(request) {
            receivedWorldviewInput = request.input;
            return { output: { storyFrame: "w", bookRules: "r" }, usage: { tokens: 1, costUsd: 0 } };
          },
        };
      },
    });
    await runtime.startCreationLoop({
      loopId: "loop-fallback",
      bookId: "brand-new-2",
      platform: "qidian",
      language: "zh",
      inspiration: "暴雨中出现的城",
      genreId: "weird-mystery",
      style: "克制",
      templateIds: [],
      targetChapters: 1,
      chapterWordCount: 2_400,
      approvalPolicy: "review",
      intentCard: { title: "雨城", instruction: "暴雨中出现的城" },
    });

    // 流水线失败不阻塞七步:无 simDir/graphId,LLM 直出兜底。
    await runtime.runNext("loop-fallback");
    expect(receivedWorldviewInput?.tianyanSimDir).toBeUndefined();
    await runtime.close();
  });

  it("reports a duplicate Creation Loop workflow id as an existing workflow", async () => {
    const root = await seedBook();
    const runtime = await createStudioTianwangRuntime({
      eventStore: await freshStore(),
      agentCardFactory: stubAgentCards(),
      projectRoot: root,
      now: () => new Date(NOW),
      loadConfig: async () => projectConfig(),
      pollIntervalMs: 10_000,
      async createFoundationPort() {
        return fixtureFoundationPort([]);
      },
    });
    const input = {
      loopId: "duplicate-loop",
      bookId: "new-book",
      platform: "qidian" as const,
      language: "zh" as const,
      inspiration: "暴雨中出现的城",
      genreId: "weird-mystery",
      style: "克制",
      templateIds: [],
      targetChapters: 1,
      chapterWordCount: 2_400,
      approvalPolicy: "review" as const,
    };
    await runtime.startCreationLoop(input);

    await expect(runtime.startCreationLoop(input)).rejects.toThrow(/already exists/i);
    await runtime.close();
  });

  it("restores Creation Loop foundation reviews across a restart", async () => {
    const root = await seedBook();
    const foundationFeedback: Array<string | undefined> = [];
    const shared = await freshStore();
    const create = () => createStudioTianwangRuntime({
      eventStore: shared,
      agentCardFactory: stubAgentCards(),
      projectRoot: root,
      now: () => new Date(NOW),
      loadConfig: async () => projectConfig(),
      pollIntervalMs: 10_000,
      async createFoundationPort() {
        return fixtureFoundationPort(foundationFeedback);
      },
    });
    const first = await create();
    stubSimulationHooks("reviewed-book");
    await first.startCreationLoop({
      loopId: "loop-reviewed-book",
      bookId: "reviewed-book",
      platform: "qidian",
      language: "zh",
      inspiration: "暴雨中出现的城",
      genreId: "weird-mystery",
      style: "克制",
      templateIds: [],
      targetChapters: 1,
      chapterWordCount: 2_400,
      approvalPolicy: "review",
      intentCard: { title: "雨城", instruction: "暴雨中出现的城" },
    });
    expect(await first.runNext("loop-reviewed-book")).toMatchObject({
      status: "awaiting_review",
      currentStepId: "intent",
    });
    await first.review("loop-reviewed-book", "intent", { decision: "confirm" });
    expect(await first.runNext("loop-reviewed-book")).toMatchObject({
      status: "awaiting_review",
      currentStepId: "worldview",
    });
    await first.review("loop-reviewed-book", "worldview", {
      decision: "reject",
      feedback: "强化记忆税规则",
    });
    await first.resume("loop-reviewed-book");
    expect(await first.runNext("loop-reviewed-book")).toMatchObject({
      status: "awaiting_review",
      currentStepId: "worldview",
    });
    expect(foundationFeedback).toEqual([undefined, "强化记忆税规则"]);
    await first.review("loop-reviewed-book", "worldview", { decision: "confirm" });
    await first.close();

    const reopened = await create();
    // 重启后剩下的待确认步骤只有 outline：title_synopsis 不出确认卡，
    // character 已并入大纲（同上，FOUNDATION_STEPS 里没有它）。
    // 书名简介遵循作者的确认策略（同上）。
    for (const stepId of ["title_synopsis", "outline"] as const) {
      expect(await runUntilSettled(reopened, "loop-reviewed-book")).toMatchObject({
        status: "awaiting_review",
        currentStepId: stepId,
      });
      await reopened.review("loop-reviewed-book", stepId, { decision: "confirm" });
    }
    await reopened.close();
  });

  it("aborts the active Harness step when the durable workflow is cancelled", async () => {
    const root = await seedBook();
    let started: (() => void) | undefined;
    const began = new Promise<void>((resolve) => { started = resolve; });
    const blocked = new Promise<void>(() => {});
    const embedder: TianwangEmbedder = {
      modelId: "fixture",
      dimensions: 4,
      async embed(texts) {
        started?.();
        await blocked;
        return texts.map(() => [0, 0, 0, 0]);
      },
    };
    const runtime = await createStudioTianwangRuntime({
      eventStore: await freshStore(),
      agentCardFactory: stubAgentCards(),
      projectRoot: root,
      now: () => new Date(NOW),
      loadConfig: async () => projectConfig(),
      pollIntervalMs: 10_000,
      retrieval: { chunkStore: fixtureChunkStore(), embedder },
    });
    await runtime.startNovelIndex({ workflowId: `${WF_ID}-cancel-index`, bookId: "book-1" });
    const running = runtime.runNext(`${WF_ID}-cancel-index`);
    await began;

    const cancelled = await runtime.cancel(`${WF_ID}-cancel-index`);
    // The blocked embed never resolves: `running` can only settle because the
    // abort signal reached the executor.
    const settled = await running;

    expect(cancelled.status).toBe("cancelled");
    expect(settled.status).toBe("cancelled");
    await runtime.close();
  });
});

async function seedBook(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tianwang-runtime-"));
  roots.push(root);
  const bookDir = join(root, "books", "book-1");
  // 名册/索引真相在持久层（bookFs 单例），种子走同一扇门写进去。
  await mkdir(join(bookDir, "chapters"), { recursive: true });
  await mkdir(join(bookDir, "story", "outline"), { recursive: true });
  await seedBookFs.writeFile(join(bookDir, "book.json"), `${JSON.stringify({
    id: "book-1",
    title: "雨城失忆录",
    platform: "qidian",
    genre: "悬疑",
    status: "active",
    targetChapters: 1,
    chapterWordCount: 3_000,
    createdAt: NOW,
    updatedAt: NOW,
  }, null, 2)}\n`, "utf-8");
  await seedBookFs.writeFile(join(bookDir, "story", "outline", "volume_map.md"), "# 卷一\n\n第 1 章：林簿调查玄镜。\n");
  const content = "## 雨幕\n林簿在雨城核验账册，玄镜映出赤塔。";
  // 引擎（@skoob/tianwang）按本机文件契约读章节：持久层写一份（注册表/门面），
  // 裸 fs 落一份本地副本 —— 等价于生产里 materializeBookFiles 物化后的状态。
  await writeFile(join(bookDir, "chapters", "0001_第一章.md"), content, "utf-8");
  await writeFile(join(bookDir, "story", "outline", "volume_map.md"), "# 卷一\n\n第 1 章：林簿调查玄镜。\n", "utf-8");
  await writeFile(join(bookDir, "book.json"), `${JSON.stringify({
    id: "book-1",
    title: "雨城失忆录",
    platform: "qidian",
    genre: "悬疑",
    status: "active",
    targetChapters: 1,
    chapterWordCount: 3_000,
    createdAt: NOW,
    updatedAt: NOW,
  }, null, 2)}\n`, "utf-8");
  await writeFile(join(bookDir, "chapters", "index.json"), `${JSON.stringify([{
    number: 1,
    title: "第一章",
    status: "imported",
    wordCount: content.length,
    createdAt: NOW,
    updatedAt: NOW,
    auditIssues: [],
    lengthWarnings: [],
  }], null, 2)}\n`, "utf-8");
  return root;
}

function fixtureRetrieval(calls: string[] = []): TianwangRetrievalOverrides {
  return {
    chunkStore: fixtureChunkStore(),
    embedder: {
      modelId: "fixture",
      dimensions: 4,
      async embed(texts) {
        calls.push(`embed:${texts.length}`);
        return texts.map(() => [0, 0, 0, 0]);
      },
    },
    reranker: {
      modelId: "fixture",
      async rerank(_query, texts) {
        return texts.map(() => 0);
      },
    },
  };
}

function fixtureChunkStore(): NonNullable<TianwangRetrievalOverrides["chunkStore"]> {
  return {
    async ensureSchema() {},
    async replaceBookChunks() {},
    async upsertChunks() {},
    async vectorSearch() {
      return [];
    },
    async fulltextSearch() {
      return [];
    },
    async getChunkGraphNode() {
      return null;
    },
    async linkChunkGraph() {
      return 0;
    },
  };
}

function fixtureTianwangAgent(
  calls: Array<{ readonly stage: string; readonly feedback?: string }>,
): TianwangWorkflowAgentFactory {
  return () => ({
    analyzer: {
      async analyzeChapter(input) {
        calls.push({ stage: `chapter:${input.chapter.id}` });
        return {
          value: {
            summary: `${input.chapter.title}冲突升级`,
            events: ["账册出现异常"],
            stateChanges: ["获得玄镜线索"],
            hooks: ["赤塔来客身份未明"],
            readerRewards: ["兑现雨城规则"],
            rhythmPosition: "escalation",
            evidenceNodeIds: [input.evidenceNodes[0]!.id],
          },
          usage: { tokens: 1, costUsd: 0.001 },
        };
      },
      async analyzeChapterBatch(input) {
        calls.push({ stage: `chapter:${input.chapters.map(({ chapter }) => chapter.id).join(",")}` });
        return {
          value: input.chapters.map(({ chapter, evidenceNodes }) => ({
            chapterNodeId: chapter.id,
            summary: `${chapter.title}冲突升级`,
            events: ["账册出现异常"],
            stateChanges: ["获得玄镜线索"],
            hooks: ["赤塔来客身份未明"],
            readerRewards: ["兑现雨城规则"],
            rhythmPosition: "escalation",
            evidenceNodeIds: [evidenceNodes[0]!.id],
          })),
          usage: { tokens: 1, costUsd: 0.001 },
        };
      },
      async planNarrativeUnits(input) {
        calls.push({ stage: "narrative" });
        return {
          value: [{
            id: "unit-1",
            title: "雨城试局",
            chapterStart: 1,
            chapterEnd: 1,
            goal: "查清玄镜来源",
            pressure: "账册正在抹去记忆",
            reversal: "玄镜会暴露持有者",
            climax: "赤塔虚影降临",
            payoff: "确认追查方向",
            dependencyIds: [],
            evidenceNodeIds: input.chapterCards.flatMap((card) => card.evidenceRefs.map((ref) => ref.nodeId)),
          }],
          usage: { tokens: 1, costUsd: 0.001 },
        };
      },
      async reduceNarrativeUnits(input) {
        calls.push({ stage: "narrative" });
        return {
          value: [{
            id: `unit-${input.chapterStart}-${input.chapterEnd}`,
            title: "雨城试局",
            chapterStart: input.chapterStart,
            chapterEnd: input.chapterEnd,
            goal: "查清玄镜来源",
            pressure: "账册正在抹去记忆",
            reversal: "玄镜会暴露持有者",
            climax: "赤塔虚影降临",
            payoff: "确认追查方向",
            dependencyIds: [],
            evidenceNodeIds: [
              ...input.chapterCards.flatMap((card) => card.evidenceRefs.map((ref) => ref.nodeId)),
              ...input.childUnits.flatMap((unit) => unit.evidenceRefs.map((ref) => ref.nodeId)),
            ],
          }],
          usage: { tokens: 1, costUsd: 0.001 },
        };
      },
      async extractDomainAssets(input) {
        calls.push({ stage: "assets" });
        return {
          value: [{
            id: "rule-1",
            type: "rule",
            name: "回声律",
            summary: "玄镜会暴露持有者",
            evidenceNodeIds: [input.chapterCards[0]!.evidenceRefs[0]!.nodeId],
          }],
          usage: { tokens: 1, costUsd: 0.001 },
        };
      },
      async buildLongAssets(input) {
        calls.push({ stage: "assets" });
        const evidenceNodeIds = input.narrativeUnits.flatMap((unit) => unit.evidenceRefs.map((ref) => ref.nodeId));
        return {
          value: {
            opening: { premise: "调查与暴露", openingHook: "玄镜显影", incitingIncident: "持有玄镜", protagonistInitialState: "失忆", centralMystery: "赤塔来源", evidenceNodeIds },
            worldview: { era: "架空近现代", setting: "雨城", socialOrder: "守夜组织封锁异常", powerSystem: "能力伴随代价", hardRules: ["玄镜留下回声"], evidenceNodeIds },
            style: { perspective: "第三人称限知", narrativeDistance: "贴近主角", proseRhythm: "短句推进", dialoguePattern: "信息差对话", suspensePattern: "先结果后追因", evidenceNodeIds },
            foreshadows: [],
            domain: {
              characters: [{ id: "character-lin", type: "character", name: "林簿", summary: "调查者", evidenceNodeIds }],
              factions: [], locations: [], artifacts: [],
              rules: [{ id: "rule-1", type: "rule", name: "回声律", summary: "玄镜会暴露持有者", evidenceNodeIds }],
              resources: [], relations: [], timelines: [],
            },
          },
          usage: { tokens: 1, costUsd: 0.001 },
        };
      },
      async buildReverseOutline(input) {
        const feedback = Reflect.get(input, "reviewFeedback");
        calls.push({
          stage: "reverse",
          ...(typeof feedback === "string" ? { feedback } : {}),
        });
        return {
          value: [{
            id: "engine-1",
            type: "story-engine",
            title: "暴露压力链",
            summary: "资源收益与身份风险同步升级",
            evidenceNodeIds: input.chapterCards.flatMap((card) => card.evidenceRefs.map((ref) => ref.nodeId)),
          }],
          usage: { tokens: 1, costUsd: 0.001 },
        };
      },
      async buildSourceSeed(input) {
        calls.push({ stage: "seed" });
        return {
          value: {
            id: "seed-book-1",
            title: "雨城来源种子",
            premise: "调查与暴露同步升级",
            openingSituation: "林簿进入雨城",
            centralConflict: "真相与安全冲突",
            protagonistAssetIds: ["character-lin"],
            factionAssetIds: [], locationAssetIds: [], artifactAssetIds: [],
            ruleAssetIds: ["rule-1"], unresolvedForeshadowIds: [],
            evidenceNodeIds: input.narrativeUnits.flatMap((unit) => unit.evidenceRefs.map((ref) => ref.nodeId)),
          },
          usage: { tokens: 1, costUsd: 0.001 },
        };
      },
    },
    distiller: {
      async distill() {
        calls.push({ stage: "distill" });
        return {
          value: {
            structures: ["目标获取与风险暴露同步升级"],
            rhythmRules: ["每次兑现后提高阻力"],
            sceneRecipes: ["目标、限制、代价"],
            qualityChecks: ["反转必须改变角色选择"],
          },
          usage: { tokens: 1, costUsd: 0.001 },
        };
      },
    },
  });
}

function fixtureFoundationPort(feedback: Array<string | undefined>): CreationFoundationPort {
  return {
    async generateWorldview(request) {
      feedback.push(request.reviewFeedback);
      return {
        output: { storyFrame: "雨城以记忆缴税。", bookRules: "失忆不可逆。" },
        usage: { tokens: 1, costUsd: 0.001 },
      };
    },
    async generateTitleSynopsis() {
      return {
        output: { title: "雨城失忆录", synopsis: "记账人寻找被收走的姓名。" },
        usage: { tokens: 1, costUsd: 0.001 },
      };
    },
    async generateOutline() {
      return {
        output: {
          volumeMap: "第一卷：失名。",
          pendingHooks: "失踪的童年记录。",
          // 智能体 = 角色卡合二为一：roles 随大纲一次生成并确认，
          // 物化时从大纲产物读（chapter-adapter.ts:147）。桩以前只在
          // generateCharacters 里给 roles，那份产出根本不被消费——
          // 于是物化必然撞上「confirmed character output must contain roles」。
          roles: [{ tier: "major", name: "林簿", content: "雨城记账人。" }],
        },
        usage: { tokens: 1, costUsd: 0.001 },
      };
    },
    async generateCharacters() {
      return {
        output: { roles: [{ tier: "major", name: "林簿", content: "雨城记账人。" }] },
        usage: { tokens: 1, costUsd: 0.001 },
      };
    },
  };
}

function recordingKnowledgeGraphStore() {
  const verifyConnectivity = vi.fn(async () => {});
  const initializeSchema = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  const replaceProjection = vi.fn(async (
    projection: { readonly nodes: ReadonlyArray<unknown>; readonly edges: ReadonlyArray<unknown> },
  ) => ({ nodeCount: projection.nodes.length, edgeCount: projection.edges.length }));
  const replaceSimulationProjection = vi.fn(async (
    projection: { readonly nodes: ReadonlyArray<unknown>; readonly edges: ReadonlyArray<unknown> },
  ) => ({ nodeCount: projection.nodes.length, edgeCount: projection.edges.length }));
  return {
    verifyConnectivity,
    initializeSchema,
    close,
    replaceSimulationProjection,
    store: {
      verifyConnectivity,
      initializeSchema,
      replaceProjection,
      replaceSimulationProjection,
      async getGraph() { return null; },
      async getNode() { return null; },
      async neighbors() { return []; },
      close,
    },
  };
}

function projectConfig(): ProjectConfig {
  return ProjectConfigSchema.parse({
    name: "runtime-test",
    version: "0.1.0",
    llm: {
      provider: "custom",
      service: "custom",
      baseUrl: "https://llm.example/v1",
      apiKey: "fixture",
      model: "fixture",
      idempotencyHeader: "Idempotency-Key",
    },
  });
}

function officialProjectConfig(): ProjectConfig {
  return ProjectConfigSchema.parse({
    name: "runtime-test",
    version: "0.1.0",
    llm: {
      provider: "openai",
      service: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "fixture",
      model: "gpt-4o-mini",
      idempotencyHeader: "Idempotency-Key",
    },
  });
}

async function runUntilSettled(
  runtime: Awaited<ReturnType<typeof createStudioTianwangRuntime>>,
  workflowId: string,
): Promise<ReturnType<typeof runtime.readWorkflow>> {
  for (let index = 0; index < 20; index += 1) {
    const snapshot = await runtime.readWorkflow(workflowId);
    if (snapshot.status !== "queued" && snapshot.status !== "running") return snapshot;
    await runtime.runNext(workflowId);
  }
  throw new Error(`Workflow ${workflowId} did not settle.`);
}
