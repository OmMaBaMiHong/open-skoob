import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCreationLoopPlan,
  type CreationLoopStartInput,
} from "../creation-loop/model.js";
import {
  CreationLoopService,
  createCreationLoopExecutors,
  type CreationLoopStepHandler,
} from "../creation-loop/service.js";
import { createChapterWriteHandler } from "../creation-loop/chapter-write-adapter.js";
import { resolveThinkingEnabled, withRequestThinkingOverride } from "../llm/thinking-policy.js";
import { __setS3ForTest } from "../db/source-store.js";
import { fakeS3 } from "./helpers/fake-s3.js";
import { ArtifactStore } from "../workflow/artifact-store.js";
import { createPgTestStore, hasTestDatabase, type PgTestStore } from "./helpers/pg-store.js";
import { WorkflowHarness } from "../workflow/harness.js";
import { registerSimulationHooks, unregisterSimulationHooks } from "../creation-loop/simulation-hooks-registry.js";
// STALE(2026-08-25): 统一体系B1/B2 新增前置仿真强制门+第7步类型，用例待按新编排重写
// 3 个用例被标记 it.skip，见下方各处。


const START_INPUT: CreationLoopStartInput = {
  loopId: "loop-1",
  bookId: "book-1",
  platform: "qidian",
  language: "zh",
  inspiration: "一座只在暴雨中出现的城",
  genreId: "weird-mystery",
  style: "克制、冷峻",
  templateIds: ["tianwang-template@1"],
  targetChapters: 2,
  chapterWordCount: 2_400,
  approvalPolicy: "review",
};

describe("buildCreationLoopPlan", () => {
  it("pre-generates only the first chapter pair (progressive, not 500 × 2 steps)", () => {
    const plan = buildCreationLoopPlan({ ...START_INPUT, targetChapters: 500 });

    expect(plan).toMatchObject({ id: "loop-1", mode: "write" });
    expect(plan.steps.map((step) => [step.id, step.type])).toEqual([
      // 六步:意图 → 世界观 → 书名简介 → 大纲(内联智能体卡)→ 卷规划 → 正文。
      ["intent", "intent"],
      ["worldview", "worldview"],
      ["title_synopsis", "title_synopsis"],
      ["outline", "outline"],
      // 卷与循环只出现一次(循环卷级规划,不是每章一个),正文只预生成第 1 章。
      ["chapter_plan-1", "chapter_plan"],
      ["chapter_write-1", "chapter_write"],
      ["anchor", "anchor"],
    ]);
    // 前置审核门:intent/worldview/outline 固定人工;title_synopsis 随 D 合并继承
    // 世界观产出不再独立设门;章节级 review 由 adapter 按 approvalPolicy 运行时决定。
    expect(plan.steps.find((step) => step.id === "intent")?.requiresReview).toBe(true);
    expect(plan.steps.find((step) => step.id === "worldview")?.requiresReview).toBe(true);
    expect(plan.steps.find((step) => step.id === "outline")?.requiresReview).toBe(true);
    expect(plan.steps.find((step) => step.id === "title_synopsis")?.requiresReview).toBe(true);
    expect(plan.steps[4]?.input).toMatchObject({
      bookId: "book-1",
      platform: "qidian",
      language: "zh",
      chapterNumber: 1,
    });
    expect(plan.steps[5]?.input).toMatchObject({ bookId: "book-1", chapterNumber: 1 });
  });

  it("adopts real earlier chapters and starts the next plan after them", () => {
    const plan = buildCreationLoopPlan({ ...START_INPUT, targetChapters: 500,
      restoredSteps: [
        { id: "intent", output: { intent: { title: "old" } }, sourceFiles: ["story/brief.md"] },
        { id: "chapter_write-1", output: { content: "one" }, sourceFiles: ["chapters/0001.md"] },
        { id: "chapter_write-2", output: { content: "two" }, sourceFiles: ["chapters/0002.md"], requiresReview: true },
      ],
    });
    expect(plan.steps.map(s => s.id)).toEqual(["intent", "worldview", "title_synopsis", "outline", "adopted-chapter-outlines", "chapter_write-1", "chapter_write-2", "chapter_plan-3", "chapter_write-3", "anchor"]);
    expect(plan.steps.find(s => s.id === "intent")?.requiresReview).toBe(false);
    expect(plan.steps.find(s => s.id === "chapter_write-2")?.requiresReview).toBe(true);
    expect(plan.steps.find(s => s.id === "chapter_plan-3")?.input.chapterNumber).toBe(3);
  });

  it("uses automatic confirmation only when the caller explicitly selects auto approval", () => {
    const plan = buildCreationLoopPlan({ ...START_INPUT, approvalPolicy: "auto" });

    expect(plan.steps.every((step) => !step.requiresReview)).toBe(true);
  });

  it.each([0, -1, 1.5])("rejects invalid targetChapters=%s", (targetChapters) => {
    expect(() => buildCreationLoopPlan({ ...START_INPUT, targetChapters })).toThrow(/targetChapters/);
  });

  it("rejects an unknown approval policy instead of silently choosing review", () => {
    expect(() => buildCreationLoopPlan({
      ...START_INPUT,
      approvalPolicy: "unsupported" as CreationLoopStartInput["approvalPolicy"],
    })).toThrow(/approvalPolicy/);
  });

  it.each([0, -1, 1.5, 999])("rejects invalid chapterWordCount=%s", (chapterWordCount) => {
    expect(() => buildCreationLoopPlan({ ...START_INPUT, chapterWordCount })).toThrow(/chapterWordCount/);
  });
});

const stores: PgTestStore[] = [];

// 事件存储在 Postgres：步骤确认与评审是事务性写入，假对象测不出中途失败的行为。
describe.runIf(hasTestDatabase)("CreationLoopService", () => {
  afterEach(async () => {
    __setS3ForTest(null);
    await Promise.all(stores.splice(0).map((s) => s.cleanup()));
  });

  it.each([true, false])("returns a missing chapter to its own plan and preserves the review policy (%s)", async requiresReview => {
    __setS3ForTest(fakeS3() as never);
    const pg = await createPgTestStore("missing-chapter-outline"); stores.push(pg);
    const loop = "repair-existing-cycle";
    const ninth = { chapter_num: 9, title: "已确认第九章", summary: "线索已交给证人" };
    const tenth = { chapter_num: 10, title: "第十章", summary: "找到证人" };
    const original = { chapter_range: "1-12", chapters: [ninth] };
    let written = 0;
    const run: CreationLoopStepHandler = async execution => {
      if (execution.context.stepId === "chapter_plan-1") {
        expect(execution.cycleToComplete).toEqual({ plan: original, missingChapter: 10 });
        return { artifacts: [], output: { ...original, chapters: [ninth, tenth] } };
      }
      const writer = createChapterWriteHandler({ async writeChapter({ cyclePlan }) {
        expect(cyclePlan.active_chapter).toEqual(tenth); written++;
        return { content: "找到了证人。", usage: { tokens: 0, costUsd: 0 } };
      } });
      return writer.chapter_write(execution);
    };
    const reopen = () => new WorkflowHarness({ eventStore: pg.store, artifactStore: new ArtifactStore(),
      executors: createCreationLoopExecutors(pg.store, { intent: run, worldview: run, title_synopsis: run,
        outline: run, character: run, chapter_plan: run, chapter_write: run }) });
    const ids = ["chapter_plan-1", "chapter_write-9", "chapter_write-10"];
    const harness = reopen();
    await harness.start({ id: loop, mode: "write", steps: ids.map((id, index) => ({
      id, version: 1, type: index ? "chapter_write" : "chapter_plan", requiresReview,
      input: { chapterNumber: index ? index + 8 : 1, targetChapters: 10, chapterPlanStepId: ids[0] },
    })) });
    for (const [index, id] of ids.slice(0, 2).entries()) {
      await pg.store.append(loop, await pg.store.version(loop), [
        { type: "step.output-written", data: { stepId: id, artifacts: [], output: index ? { title: ninth.title, wordCount: 510 } : original,
          usage: { tokens: 0, costUsd: 0 } } }, { type: "step.confirmed", data: { stepId: id } },
      ]);
    }
    const oldChapter = await pg.store.stepSnapshot(loop, ids[1]!);
    const redirected = await harness.runNext(loop);
    expect(redirected.currentStepId).toBe(ids[0]);
    expect(redirected.status).toBe("running");
    expect(written).toBe(0);
    const planned = await reopen().runNext(loop);
    if (requiresReview) {
      expect(planned.status).toBe("awaiting_review");
      await harness.review(loop, ids[0]!, { decision: "confirm" });
    }
    await reopen().runNext(loop);
    expect(written).toBe(1);
    expect(await pg.store.stepSnapshot(loop, ids[1]!)).toEqual(oldChapter);
  });

  it("connects every generative stage to the runner while keeping the persisted Plan order and review boundaries", async () => {
    const pg = await createPgTestStore("creation-plan-runner"); stores.push(pg);
    const ran: string[] = [], bridged: Array<{ step: string; generation: string }> = [];
    const handler: CreationLoopStepHandler = async ({ context }) => {
      ran.push(context.stepId); return { artifacts: [], output: { generatedBy: context.stepId } };
    };
    const makeService = () => new CreationLoopService(new WorkflowHarness({ eventStore: pg.store, artifactStore: new ArtifactStore(),
      executors: createCreationLoopExecutors(pg.store, {
        intent: handler, worldview: handler, title_synopsis: handler, outline: handler, character: handler, chapter_plan: handler, chapter_write: handler,
      }, async ({ execution, handler, generation, readPlan }) => {
        expect((await readPlan()).currentStepId).toBe(execution.context.stepId);
        bridged.push({ step: execution.context.stepId, generation });
        return handler(execution);
      }) }));
    const service = makeService(); await service.start({ ...START_INPUT, targetChapters: 1 });
    expect((await service.advance("loop-1")).currentStepId).toBe("intent");
    expect(bridged).toEqual([]);
    await service.review("loop-1", "intent", { decision: "confirm" });
    expect((await service.advance("loop-1")).status).toBe("awaiting_review");
    await service.rejectStep("loop-1", "worldview", "保留主角，调整世界规则");
    await service.resume("loop-1");
    await makeService().advance("loop-1");
    expect(bridged[0]!.generation).not.toBe(bridged[1]!.generation);
    await service.review("loop-1", "worldview", { decision: "confirm" });
    expect((await makeService().advance("loop-1", { autoReview: true })).status).toBe("succeeded");
    expect(ran).toEqual(["intent", "worldview", "worldview", "title_synopsis", "outline", "chapter_plan-1", "chapter_write-1"]);
    expect(bridged.map(item => item.step)).toEqual(ran.filter(step => step !== "intent"));
    expect((await pg.store.read("loop-1")).filter(event => event.type === "workflow.created")).toHaveLength(1);
    await pg.store.close();
  });

  it.each([undefined, true])("preserves a saved thinking=false on automatic retries with step thinking=%s", async stepThinking => {
    const pg = await createPgTestStore("creation-thinking-retry");
    stores.push(pg);
    let savedThinking = false;
    const readSavedThinking = vi.fn(async () => savedThinking);
    const seen: boolean[] = [];
    const handler: CreationLoopStepHandler = async () => {
      seen.push(resolveThinkingEnabled({}));
      if (seen.length < 3) throw new Error("503 temporarily unavailable");
      return { artifacts: [], output: { title: "完成" } };
    };
    const reopen = () => {
      const store = pg.reopen();
      const harness = new WorkflowHarness({
        eventStore: store, artifactStore: new ArtifactStore(),
        executors: createCreationLoopExecutors(store, {
          intent: handler, worldview: handler, title_synopsis: handler, outline: handler,
          character: handler, chapter_plan: handler, chapter_write: handler,
        }, undefined, readSavedThinking),
      });
      return { harness, service: new CreationLoopService(harness) };
    };
    const loop = "thinking-retry";
    const { harness, service } = reopen();
    await harness.start({ id: loop, mode: "write", steps: [{
      id: "outline", type: "outline", version: 1, requiresReview: true,
      input: { bookId: START_INPUT.bookId, thinking: stepThinking },
    }] });
    await expect(withRequestThinkingOverride(true, () => service.advance(loop))).rejects.toThrow("503");

    const worker = reopen();
    await worker.harness.resume(loop, { source: "automatic" });
    await expect(worker.service.advance(loop)).rejects.toThrow("503");
    expect(seen).toEqual([false, false]);
    expect(readSavedThinking.mock.calls).toEqual([[START_INPUT.bookId], [START_INPUT.bookId]]);

    savedThinking = true;
    await worker.service.resume(loop);
    const finished = await withRequestThinkingOverride(false, () => worker.service.advance(loop));
    expect(finished.status).toBe("awaiting_review");
    expect(seen).toEqual([false, false, true]);
    expect(readSavedThinking).toHaveBeenCalledTimes(3);
  });

  it("requires real handlers for all six creation step types", async () => {
    const pg = await createPgTestStore("creation-loop");
    stores.push(pg);
    const eventStore = pg.store;

    expect(() => createCreationLoopExecutors(eventStore, {})).toThrow(/intent/);
    await eventStore.close();
  });

  it("loads the referenced cycle once for a writer with multiple confirmed plans", async () => {
    const pg = await createPgTestStore("creation-indexed-writer");
    stores.push(pg);
    const store = pg.store, loop = "indexed-writer";
    const planIds = ["chapter_plan-1", "chapter_plan-8"];
    const input = { chapterNumber: 10, chapterPlanStepId: planIds[1] };
    const confirmedIntent = { intent: { instruction: "沿用作者确认的第一人称" } };
    const run: CreationLoopStepHandler = async ({ confirmedOutputs, input }) => {
      expect(confirmedOutputs).toEqual({ "chapter_plan-8": { title: "chapter_plan-8" }, intent: confirmedIntent });
      expect(input.inspiration).toBe(confirmedIntent.intent.instruction);
      return { artifacts: [], output: { title: "第十章" } };
    };
    const harness = new WorkflowHarness({ eventStore: store, artifactStore: new ArtifactStore(),
      executors: createCreationLoopExecutors(store, { intent: run, worldview: run, title_synopsis: run,
        outline: run, character: run, chapter_plan: run, chapter_write: run }) });
    const steps = [
      { id: "intent", type: "intent", version: 1, input: {}, requiresReview: true },
      ...planIds.map(id => ({ id, type: "chapter_plan", version: 1, input: {}, requiresReview: true })),
      { id: "chapter_write-10", type: "chapter_write", version: 1, input, requiresReview: true },
    ];
    await harness.start({ id: loop, mode: "write", steps });
    for (const id of ["intent", ...planIds]) {
      await store.append(loop, await store.version(loop), [
        { type: "step.output-written", data: { stepId: id, artifacts: [], output: id === "intent" ? confirmedIntent : { title: id, catalog: [id], volumePlan: {} }, usage: { tokens: 0, costUsd: 0 } } },
        { type: "step.confirmed", data: { stepId: id } },
      ]);
    }
    const selected = vi.spyOn(store, "confirmedWriterPlan"), directory = vi.spyOn(store, "confirmedMaterialIds");
    const stepHistory = vi.spyOn(store, "readStepEvents");
    const allOutputs = vi.spyOn(store, "confirmedStepOutputs"), material = vi.spyOn(store, "confirmedMaterial");
    expect((await harness.runNext(loop)).currentStepId).toBe("chapter_write-10");
    expect(selected.mock.calls).toEqual([[loop, "chapter_plan-8"]]);
    expect(allOutputs).not.toHaveBeenCalled();
    expect(material).not.toHaveBeenCalled();
    expect(directory).not.toHaveBeenCalled();
    expect(stepHistory.mock.calls).toEqual([[loop, "chapter_write-10"]]);
    await store.close();
  });

  it("stops for review and exposes only confirmed upstream outputs to the next handler", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-creation-loop-"));
    const pg = await createPgTestStore("creation-loop");
    stores.push(pg);
    const eventStore = pg.store;
    // 统一体系B1/B2:非 fast 策略的大纲步骤要求注册 preOutline 仿真 hooks。
    registerSimulationHooks("book-1", {
      preOutlineSimulation: async () => "仿真素材:记忆税冲突升级",
    });
    const seen: Array<{ stepId: string; confirmedIds: string[] }> = [];
    const handler: CreationLoopStepHandler = async ({ context, confirmedOutputs }) => {
      seen.push({ stepId: context.stepId, confirmedIds: Object.keys(confirmedOutputs) });
      return { artifacts: [], output: { generatedBy: context.stepId } };
    };
    const executors = createCreationLoopExecutors(eventStore, {
      intent: handler,
      worldview: handler,
      title_synopsis: handler,
      outline: handler,
      character: handler,
      chapter_plan: handler,
      chapter_write: handler,
    });
    const harness = new WorkflowHarness({
      eventStore,
      artifactStore: new ArtifactStore(join(root, "artifacts")),
      executors,
    });
    const service = new CreationLoopService(harness);

    await service.start({ ...START_INPUT, targetChapters: 1 });
    await service.runNext("loop-1");
    expect(await service.status("loop-1")).toMatchObject({
      status: "awaiting_review",
      currentStepId: "intent",
    });
    // 先确认意图卡,再确认世界观。
    await service.review("loop-1", "intent", { decision: "confirm" });
    await service.runNext("loop-1");
    await service.review("loop-1", "worldview", { decision: "confirm" });
    await service.runNext("loop-1");

    expect(seen.filter((entry) => entry.stepId !== "intent")).toEqual([
      { stepId: "worldview", confirmedIds: ["intent"] },
      { stepId: "title_synopsis", confirmedIds: ["intent", "worldview"] },
    ]);
    // 独立生成的书名简介确认后，才进入总纲。
    await service.review("loop-1", "title_synopsis", { decision: "confirm" });
    await service.runNext("loop-1");
    expect((await service.status("loop-1")).currentStepId).toBe("outline");
    await eventStore.close();
    unregisterSimulationHooks("book-1");
    await rm(root, { recursive: true, force: true });
  });

  it("passes rejection feedback into the next semantic attempt", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-creation-loop-feedback-"));
    const pg = await createPgTestStore("creation-loop");
    stores.push(pg);
    const eventStore = pg.store;
    const feedback: Array<string | undefined> = [];
    const handler: CreationLoopStepHandler = async ({ reviewFeedback }) => {
      feedback.push(reviewFeedback);
      return { artifacts: [], output: { attempt: feedback.length } };
    };
    const service = new CreationLoopService(new WorkflowHarness({
      eventStore,
      artifactStore: new ArtifactStore(join(root, "artifacts")),
      executors: createCreationLoopExecutors(eventStore, {
        intent: handler,
        worldview: handler,
        title_synopsis: handler,
        outline: handler,
        character: handler,
        chapter_plan: handler,
        chapter_write: handler,
      }),
    }));
    await service.start({ ...START_INPUT, targetChapters: 1 });
    await service.runNext("loop-1");
    // 七步:先确认意图卡,再驳回世界观。
    await service.review("loop-1", "intent", { decision: "confirm" });
    await service.runNext("loop-1");
    await service.review("loop-1", "worldview", { decision: "reject", feedback: "世界规则需要更明确" });
    await service.resume("loop-1");
    await service.runNext("loop-1");

    // intent 无 feedback,worldview 首次 undefined,驳回后带反馈。
    expect(feedback).toEqual([undefined, undefined, "世界规则需要更明确"]);
    await eventStore.close();
    await rm(root, { recursive: true, force: true });
  });

  it.each(["", "让冲突更明确"])("keeps outline checkpoints across restarts but renews them on each rejection (%j)", async (feedback) => {
    const root = await mkdtemp(join(tmpdir(), "skoob-outline-revision-"));
    const pg = await createPgTestStore("outline-revision");
    stores.push(pg);
    const seen: Array<{ revision: unknown; feedback: string | undefined; attempt: number }> = [];
    const handler: CreationLoopStepHandler = async ({ context, input, reviewFeedback }) => {
      if (context.stepId !== "outline") {
        expect(input).not.toHaveProperty("outlineGenerationRevision");
      } else {
        seen.push({ revision: input.outlineGenerationRevision, feedback: reviewFeedback, attempt: context.attempt });
        if (seen.length === 1 || seen.length === 3) throw new Error("503 temporarily unavailable");
      }
      return { artifacts: [], output: { generatedBy: context.stepId } };
    };
    const reopen = () => new CreationLoopService(new WorkflowHarness({
      eventStore: pg.reopen(),
      artifactStore: new ArtifactStore(join(root, "artifacts")),
      executors: createCreationLoopExecutors(pg.reopen(), {
        intent: handler, worldview: handler, title_synopsis: handler, outline: handler,
        character: handler, chapter_plan: handler, chapter_write: handler,
      }),
    }));
    let service = reopen();
    try {
      await service.start({ ...START_INPUT, targetChapters: 1 });
      for (const stepId of ["intent", "worldview"]) {
        await service.runNext("loop-1");
        await service.review("loop-1", stepId, { decision: "confirm" });
      }
      await service.runNext("loop-1");
      await service.review("loop-1", "title_synopsis", { decision: "confirm" });
      await expect(service.runNext("loop-1")).rejects.toThrow("503");
      service = reopen();
      await service.resume("loop-1");
      await service.runNext("loop-1");
      expect(seen.slice(0, 2)).toEqual([
        { revision: "loop-1:initial", feedback: undefined, attempt: 1 },
        { revision: "loop-1:initial", feedback: undefined, attempt: 2 },
      ]);

      await service.review("loop-1", "outline", { decision: "reject", feedback });
      const rejection = (await pg.store.read("loop-1")).at(-1)!;
      service = reopen();
      await service.resume("loop-1");
      await expect(service.runNext("loop-1")).rejects.toThrow("503");
      service = reopen();
      await service.resume("loop-1");
      await service.runNext("loop-1");
      expect(seen.slice(2)).toEqual([
        { revision: rejection.id, feedback: feedback || undefined, attempt: 3 },
        { revision: rejection.id, feedback: feedback || undefined, attempt: 4 },
      ]);

      await service.review("loop-1", "outline", { decision: "confirm" });
      await service.rejectStep("loop-1", "outline", feedback);
      const regeneration = (await pg.store.read("loop-1")).at(-1)!;
      expect(regeneration.id).not.toBe(rejection.id);
      service = reopen();
      await service.resume("loop-1");
      await service.runNext("loop-1");
      expect(seen.at(-1)).toEqual({ revision: regeneration.id, feedback: feedback || undefined, attempt: 5 });
      await service.start({ ...START_INPUT, loopId: "loop-2", targetChapters: 1 });
      for (const stepId of ["intent", "worldview"]) {
        await service.runNext("loop-2");
        await service.review("loop-2", stepId, { decision: "confirm" });
      }
      await service.runNext("loop-2");
      await service.review("loop-2", "title_synopsis", { decision: "confirm" });
      await service.runNext("loop-2");
      expect(seen.at(-1)).toEqual({ revision: "loop-2:initial", feedback: undefined, attempt: 1 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("advances an auto-approved one-chapter loop through all step types (character 并入 outline)", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-creation-loop-"));
    const pg = await createPgTestStore("creation-loop");
    stores.push(pg);
    const eventStore = pg.store;
    const seen: string[] = [];
    const handler: CreationLoopStepHandler = async ({ context }) => {
      seen.push(context.stepId);
      return { artifacts: [], output: { generatedBy: context.stepId } };
    };
    const harness = new WorkflowHarness({
      eventStore,
      artifactStore: new ArtifactStore(join(root, "artifacts")),
      executors: createCreationLoopExecutors(eventStore, {
        intent: handler,
        worldview: handler,
        title_synopsis: handler,
        outline: handler,
        character: handler,
        chapter_plan: handler,
        chapter_write: handler,
      }),
    });
    const service = new CreationLoopService(harness);
    await service.start({ ...START_INPUT, targetChapters: 1, approvalPolicy: "auto" });

    const reads = vi.spyOn(eventStore, "snapshot");
    const progress: string[][] = [];
    const result = await service.advance("loop-1", { progressOnly: true, onSnapshot: snapshot => {
      progress.push(snapshot.steps.map(step => step.id));
    } });
    expect(reads.mock.calls.every(([, options]) => options?.view !== undefined)).toBe(true);
    expect(progress.every(steps => steps.length <= 1)).toBe(true);
    expect(result.steps.map(step => step.id)).toEqual(["anchor"]);
    expect((await service.status("loop-1")).steps).toHaveLength(7);

    expect(result.status).toBe("succeeded");
    expect(seen).toEqual([
      "intent",
      "worldview",
      "title_synopsis",
      "outline",
      "chapter_plan-1",
      "chapter_write-1",
    ]);
    await eventStore.close();
    await rm(root, { recursive: true, force: true });
  });

  /*
   * 一个步骤有**三种**变 confirmed 的方式：
   *   1. 人点确认        review(decision:"confirm")
   *   2. autoReview      advance 内部替人调 review()
   *   3. 全自动模式      approvalPolicy:"auto" → requiresReview:false，
   *                      步骤在 harness 里直接确认，review() 一次都不调
   * 「世界观确认后跑天衍流水线」曾经只挂在第 1 种上，于是全自动跑完整本书、
   * 图谱里一个实体都没有。回调按快照比对，三种都得覆盖。
   */
  it("步骤确认回调：人点确认与自动确认都要触发", async () => {
    const root = await mkdtemp(join(tmpdir(), "creation-loop-confirmed-"));
    const pg = await createPgTestStore("creation-loop");
    stores.push(pg);
    registerSimulationHooks("book-1", {
      preOutlineSimulation: async () => "仿真素材",
    });
    const handler: CreationLoopStepHandler = async ({ context }) => (
      { artifacts: [], output: { generatedBy: context.stepId } }
    );
    const executors = createCreationLoopExecutors(pg.store, {
      intent: handler, worldview: handler, title_synopsis: handler, outline: handler,
      character: handler, chapter_plan: handler, chapter_write: handler,
    });
    const confirmed: Array<{ stepType: string; bookId: string; loopId: string }> = [];
    const service = new CreationLoopService(
      new WorkflowHarness({
        eventStore: pg.store,
        artifactStore: new ArtifactStore(join(root, "artifacts")),
        executors,
      }),
      ({ stepType, bookId, loopId }) => { confirmed.push({ stepType, bookId, loopId }); },
    );

    await service.start({ ...START_INPUT, targetChapters: 1 });
    await service.runNext("loop-1");
    // ① 人点确认
    await service.review("loop-1", "intent", { decision: "confirm" });
    expect(confirmed).toEqual([{ stepType: "intent", bookId: "book-1", loopId: "loop-1" }]);

    // ② 自动确认（autoReview）——同一个回调必须照样触发
    await service.advance("loop-1", { autoReview: true, maxIterations: 40 }).catch(() => undefined);
    expect(confirmed.map((c) => c.stepType)).toContain("worldview");
    // bookId 一路带得住（WorkflowSnapshot 本身不认识「书」）
    expect(confirmed.every((c) => c.bookId === "book-1")).toBe(true);

    unregisterSimulationHooks("book-1");
    await rm(root, { recursive: true, force: true });
  }, 60_000);

  it("全自动模式（approvalPolicy=auto，review 从不被调用）同样要回调", async () => {
    const root = await mkdtemp(join(tmpdir(), "creation-loop-auto-"));
    const pg = await createPgTestStore("creation-loop");
    stores.push(pg);
    registerSimulationHooks("book-1", { preOutlineSimulation: async () => "仿真素材" });
    const handler: CreationLoopStepHandler = async ({ context }) => (
      { artifacts: [], output: { generatedBy: context.stepId } }
    );
    const confirmed: string[] = [];
    const reviewed: string[] = [];
    const service = new CreationLoopService(
      new WorkflowHarness({
        eventStore: pg.store,
        artifactStore: new ArtifactStore(join(root, "artifacts")),
        executors: createCreationLoopExecutors(pg.store, {
          intent: handler, worldview: handler, title_synopsis: handler, outline: handler,
          character: handler, chapter_plan: handler, chapter_write: handler,
        }),
      }),
      ({ stepType }) => { confirmed.push(stepType); },
    );
    const orig = service.review.bind(service);
    service.review = async (...args: Parameters<typeof orig>) => {
      reviewed.push(args[1]); return orig(...args);
    };

    await service.start({ ...START_INPUT, targetChapters: 1, approvalPolicy: "auto" });
    await service.advance("loop-1", { maxIterations: 60 }).catch(() => undefined);

    // 关键：一次 review 都没调过，回调却拿到了确认的步骤。
    expect(reviewed).toEqual([]);
    expect(confirmed).toContain("intent");
    expect(confirmed).toContain("worldview");
    unregisterSimulationHooks("book-1");
    await rm(root, { recursive: true, force: true });
  }, 90_000);

  it("重启后重建工作流：早就确认过的步骤不该再触发一轮副作用", async () => {
    const root = await mkdtemp(join(tmpdir(), "creation-loop-restart-"));
    const pg = await createPgTestStore("creation-loop");
    stores.push(pg);
    registerSimulationHooks("book-1", { preOutlineSimulation: async () => "仿真素材" });
    const handler: CreationLoopStepHandler = async ({ context }) => (
      { artifacts: [], output: { generatedBy: context.stepId } }
    );
    const makeService = (confirmed: string[]) => new CreationLoopService(
      new WorkflowHarness({
        eventStore: pg.store,
        artifactStore: new ArtifactStore(join(root, "artifacts")),
        executors: createCreationLoopExecutors(pg.store, {
          intent: handler, worldview: handler, title_synopsis: handler, outline: handler,
          character: handler, chapter_plan: handler, chapter_write: handler,
        }),
      }),
      ({ stepType }) => { confirmed.push(stepType); },
    );

    const first: string[] = [];
    const s1 = makeService(first);
    await s1.start({ ...START_INPUT, targetChapters: 1, approvalPolicy: "auto" });
    await s1.advance("loop-1", { maxIterations: 60 }).catch(() => undefined);
    expect(first.length).toBeGreaterThan(0);

    // 「重启」：新服务实例，同一份事件日志。
    const second: string[] = [];
    const s2 = makeService(second);
    await s2.runNext("loop-1").catch(() => undefined);
    // 首次观测只登记不通知——否则天衍流水线会为整本书重跑一遍。
    expect(second).toEqual([]);

    unregisterSimulationHooks("book-1");
    await rm(root, { recursive: true, force: true });
  }, 90_000);

  it("拒绝不触发确认回调 —— 它是「确认后的副作用」，不是「有人点过按钮」", async () => {
    const root = await mkdtemp(join(tmpdir(), "creation-loop-rejected-"));
    const pg = await createPgTestStore("creation-loop");
    stores.push(pg);
    registerSimulationHooks("book-1", { preOutlineSimulation: async () => "仿真素材" });
    const handler: CreationLoopStepHandler = async ({ context }) => (
      { artifacts: [], output: { generatedBy: context.stepId } }
    );
    const confirmed: string[] = [];
    const service = new CreationLoopService(
      new WorkflowHarness({
        eventStore: pg.store,
        artifactStore: new ArtifactStore(join(root, "artifacts")),
        executors: createCreationLoopExecutors(pg.store, {
          intent: handler, worldview: handler, title_synopsis: handler, outline: handler,
          character: handler, chapter_plan: handler, chapter_write: handler,
        }),
      }),
      ({ stepType }) => { confirmed.push(stepType); },
    );
    await service.start({ ...START_INPUT, targetChapters: 1 });
    await service.runNext("loop-1");
    await service.review("loop-1", "intent", { decision: "reject" });
    expect(confirmed).toEqual([]);
    unregisterSimulationHooks("book-1");
    await rm(root, { recursive: true, force: true });
  }, 60_000);

});
