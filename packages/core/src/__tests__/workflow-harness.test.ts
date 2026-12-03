import { createHash } from "node:crypto";
import { rm } from "../state/book-fs.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, beforeEach} from "vitest";
import { ArtifactStore } from "../workflow/artifact-store.js";
import type { WorkflowBudget, WorkflowStepExecutor } from "../workflow/contracts.js";
import { createPgTestStore, hasTestDatabase, type PgTestStore } from "./helpers/pg-store.js";
import { __setS3ForTest } from "../db/source-store.js";
import { fakeS3 } from "./helpers/fake-s3.js";
import { WorkflowHarness, hasPendingStepEffects } from "../workflow/harness.js";
import { LLMConnectionError } from "../llm/provider.js";
import { latestReviewFeedback } from "../creation-loop/service.js";

/*
 * 工作流 id 每次跑都换：产物存在**共享的**对象存储里，不再是每个用例一个
 * 临时目录。id 写死的话跨文件并行的用例会往同一个键上写不同内容，
 * 报「already exists / failed persisted digest verification」，
 * 看起来像存储实现有并发 bug。
 */
let WF_ID = "";
beforeEach(() => {
  WF_ID = `test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  // 产物存储注入内存 fake，单测不依赖本机 MinIO。
  __setS3ForTest(fakeS3() as never);
});


const roots: string[] = [];
const stores: PgTestStore[] = [];
async function makeRuntime(executors: ReadonlyArray<WorkflowStepExecutor>, readExecutionModel?: () => { ownerId: string; service: string; model: string } | undefined) {
  const root = await mkdtemp(join(tmpdir(), "skoob-workflow-harness-"));
  roots.push(root);
  const pg = await createPgTestStore("harness");
  stores.push(pg);
  const artifactStore = new ArtifactStore(join(root, "artifacts"));
  const harness = new WorkflowHarness({ eventStore: pg.store, artifactStore, executors, readExecutionModel });
  return { root, pg, eventStore: pg.store, artifactStore, harness };
}

function fingerprint(input: Readonly<Record<string, unknown>>): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

it.each([
  [{pendingEffects:true},true],
  [{agentSync:{ok:false,error:'档案待补'}},true],
  [{pendingEffects:false,agentSync:{ok:false}},true],
  [{pendingEffects:false,agentSync:{ok:true}},false],
  [{agentSync:{ok:true}},false],
  [{},false],
  [null,false],
] as const)('recognizes incomplete workflow effects without changing workflow state: %j', (output,pending)=>{
  expect(hasPendingStepEffects(output)).toBe(pending);
});

// 事件存储在 Postgres：乐观并发与 lease 抢占用假对象测不出来。
describe.runIf(hasTestDatabase)("WorkflowHarness", () => {
  it("persists the selected execution model before the first paid step call", async () => {
    const choice = { ownerId: "owner", service: "custom:flash", model: "flash" };
    let selected: typeof choice | undefined = choice;
    const step = { id: "writer", type: "chapter_write", version: 1, input: {}, requiresReview: true };
    const { harness, eventStore } = await makeRuntime([{
      type: step.type, version: step.version, fingerprint,
      async execute() { throw new Error("503 Service Unavailable"); },
    }], () => selected);
    await harness.start({ id: WF_ID, mode: "write", steps: [step] });
    await expect(harness.runNext(WF_ID)).rejects.toThrow("503 Service Unavailable");
    expect((await harness.status(WF_ID)).status).toBe("failed");
    expect((await eventStore.read(WF_ID)).find(event => event.type === "step.started")?.data).toMatchObject({ stepId: step.id, executionModel: choice });
    expect(await eventStore.readExecutionModel(WF_ID)).toEqual(choice);
    selected = { ...choice, model: "deepseek-flash" };
    await harness.rejectStep(WF_ID, step.id, "", { restartFailedAtVersion: await eventStore.version(WF_ID) });
    expect(await eventStore.readExecutionModel(WF_ID)).toEqual(selected);
    await expect(harness.runNext(WF_ID)).rejects.toThrow("503");
    await harness.resume(WF_ID, { source: "automatic" });
    expect(await eventStore.readExecutionModel(WF_ID)).toEqual(selected);
    await expect(harness.runNext(WF_ID)).rejects.toThrow("503");
    selected = undefined;
    await harness.resume(WF_ID, { source: "user" });
    expect(await eventStore.readExecutionModel(WF_ID)).toBeUndefined();
  });

  it("starts a fresh revision for an explicit failed-step retry and keeps earlier author feedback", async () => {
    let attempt = 0;
    const stepId = "chapter_write-2";
    const runtime = await makeRuntime([{
      type: "chapter_write", version: 1, fingerprint,
      async execute() {
        ++attempt;
        if (attempt === 2) throw new Error("interrupted");
        return { artifacts: [], output: { content: attempt === 1 ? "旧稿" : "新稿" } };
      },
    }]);
    const { harness, eventStore } = runtime;
    await harness.start({ id: WF_ID, mode: "write", steps: [{ id: stepId, type: "chapter_write", version: 1, input: {}, requiresReview: true }] });
    await harness.runNext(WF_ID);
    await harness.rejectStep(WF_ID, stepId, "写成第一人称");
    await harness.resume(WF_ID);
    await expect(harness.runNext(WF_ID)).rejects.toThrow("interrupted");
    const failed = await harness.status(WF_ID);

    const [restarted, duplicate] = await Promise.all([
      harness.rejectStep(WF_ID, stepId, "", { restartFailedAtVersion: failed.version }),
      harness.rejectStep(WF_ID, stepId, "", { restartFailedAtVersion: failed.version }),
    ]);
    expect(restarted.status).toBe("running");
    expect(duplicate).toEqual(restarted);
    const events = await eventStore.read(WF_ID);
    expect(events.slice(-2).map(event => [event.type, event.data])).toEqual([
      ["step.rejected", { stepId }],
      ["workflow.resumed", { source: "user" }],
    ]);
    expect(latestReviewFeedback(events, stepId)).toBe("写成第一人称");
    const result = await harness.runNext(WF_ID);
    expect(result.steps[0]).toMatchObject({ attempt: 3, status: "awaiting_review", output: { content: "新稿" } });
  });

  it("rejects a late executor at a persistence boundary after its lease is released", async () => {
    let check: (() => Promise<void>) | undefined;
    let started!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const runtime = await makeRuntime([{
      type: "guarded", version: 1, fingerprint,
      async execute(context) {
        check = context.assertActive;
        started();
        await blocked;
        await context.assertActive!();
        return { artifacts: [], output: {} };
      },
    }]);
    await runtime.harness.start({ id: "guarded", mode: "write", steps: [{ id: "draft", type: "guarded", version: 1, input: {}, requiresReview: false }] });
    const running = runtime.harness.runNext("guarded");
    await ready;
    expect(check).toBeTypeOf("function");
    await check!();
    await runtime.pg.schema.pool.query("DELETE FROM workflow_leases WHERE workflow_id = 'guarded'");
    await expect(check!()).rejects.toThrow(/lease/);
    release();
    await expect(running).rejects.toThrow(/lease/);
    await runtime.eventStore.close();
  });
  afterEach(async () => {
    __setS3ForTest(null);
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
    await Promise.all(stores.splice(0).map((s) => s.cleanup()));
  });

  it("survives restart at review, confirms the step, and finishes the remaining plan", async () => {
    const executor: WorkflowStepExecutor = {
      type: "write-artifact",
      version: 1,
      fingerprint,
      async execute(context, input) {
        const artifact = await context.artifacts.write({
          workflowId: context.workflowId,
          stepId: context.stepId,
          artifactId: `${context.stepId}-output`,
          kind: "test-output",
          schemaVersion: 1,
          relativePath: `${context.stepId}.json`,
          content: `${JSON.stringify(input)}\n`,
        });
        return { artifacts: [artifact], output: { accepted: true } };
      },
    };
    const runtime = await makeRuntime([executor]);
    await runtime.harness.start({
      id: "workflow-1",
      mode: "write",
      steps: [
        { id: "outline", type: "write-artifact", version: 1, input: { chapter: 1 }, requiresReview: true },
        { id: "draft", type: "write-artifact", version: 1, input: { chapter: 2 }, requiresReview: false },
      ],
    });

    await runtime.harness.runNext("workflow-1");
    const awaitingReview = await runtime.harness.status("workflow-1");
    expect(awaitingReview).toMatchObject({
      status: "awaiting_review",
      currentStepId: "outline",
    });
    expect(awaitingReview.steps[0]).toMatchObject({
      id: "outline",
      status: "awaiting_review",
      attempt: 1,
    });
    await runtime.eventStore.close();

    // 同一个 schema 上再开一个 store = 进程重启后重新连上同一个库。
    const reopenedStore = runtime.pg.reopen();
    const reopened = new WorkflowHarness({
      eventStore: reopenedStore,
      artifactStore: runtime.artifactStore,
      executors: [executor],
    });
    expect((await reopened.status("workflow-1")).status).toBe("awaiting_review");
    const confirmations = await Promise.allSettled([
      reopened.review("workflow-1", "outline", { decision: "confirm" }),
      reopened.review("workflow-1", "outline", { decision: "confirm" }),
    ]);
    expect(confirmations.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect((await reopenedStore.readStepEvents("workflow-1", "outline")).filter(event => event.type === "step.confirmed")).toHaveLength(1);
    await reopened.runNext("workflow-1");

    expect(await reopened.status("workflow-1")).toMatchObject({
      status: "succeeded",
      currentStepId: null,
      steps: [
        { id: "outline", status: "confirmed", attempt: 1 },
        { id: "draft", status: "confirmed", attempt: 1 },
      ],
    });
    await reopenedStore.close();
  });

  it("increments attempt after failure and never re-executes a succeeded fingerprint", async () => {
    let calls = 0;
    const executor: WorkflowStepExecutor = {
      type: "flaky",
      version: 1,
      fingerprint,
      async execute() {
        calls += 1;
        if (calls === 1) throw new Error("transient failure");
        return { artifacts: [], output: { ok: true } };
      },
    };
    const { eventStore, harness } = await makeRuntime([executor]);
    await harness.start({
      id: "workflow-1",
      mode: "seed",
      steps: [{ id: "collect", type: "flaky", version: 1, input: { source: "fixture" }, requiresReview: false }],
    });

    await expect(harness.runNext("workflow-1")).rejects.toThrow("transient failure");
    expect((await harness.status("workflow-1")).steps[0]).toMatchObject({ status: "failed", attempt: 1 });
    await harness.runNext("workflow-1");
    await harness.runNext("workflow-1");

    expect(calls).toBe(2);
    expect(await harness.status("workflow-1")).toMatchObject({
      status: "succeeded",
      steps: [{ status: "confirmed", attempt: 2 }],
    });
    await eventStore.close();
  });

  it("persists pause/resume and propagates cancellation to a running executor", async () => {
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const executor: WorkflowStepExecutor = {
      type: "wait",
      version: 1,
      fingerprint,
      async execute(context) {
        started?.();
        await new Promise<void>((_resolve, reject) => {
          context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true });
        });
        return { artifacts: [], output: {} };
      },
    };
    const { eventStore, harness } = await makeRuntime([executor]);
    await harness.start({
      id: "workflow-1",
      mode: "simulate",
      steps: [{ id: "round", type: "wait", version: 1, input: {}, requiresReview: false }],
    });
    await harness.pause("workflow-1");
    expect((await harness.status("workflow-1")).status).toBe("paused");
    await harness.resume("workflow-1");

    const running = harness.runNext("workflow-1");
    await startedPromise;
    await harness.cancel("workflow-1");
    await running;

    expect(await harness.status("workflow-1")).toMatchObject({
      status: "cancelled",
      steps: [{ status: "cancelled" }],
    });
    await eventStore.close();
  });

  it("prevents concurrent workers from executing the same step", async () => {
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const executor: WorkflowStepExecutor = {
      type: "exclusive",
      version: 1,
      fingerprint,
      async execute() {
        started?.();
        await blocked;
        return { artifacts: [], output: {} };
      },
    };
    const runtime = await makeRuntime([executor]);
    await runtime.harness.start({
      id: "workflow-1",
      mode: "index",
      steps: [{ id: "build", type: "exclusive", version: 1, input: {}, requiresReview: false }],
    });
    const secondStore = runtime.pg.reopen();
    const second = new WorkflowHarness({
      eventStore: secondStore,
      artifactStore: runtime.artifactStore,
      executors: [executor],
      ownerId: "worker-b",
    });

    const firstRun = runtime.harness.runNext("workflow-1");
    await startedPromise;
    await expect(runtime.harness.runNext("workflow-1")).rejects.toThrow(/active step/);
    await expect(second.runNext("workflow-1")).rejects.toThrow(/leased by another worker/);
    release?.();
    await firstRun;

    expect((await runtime.harness.status("workflow-1")).status).toBe("succeeded");
    secondStore.close();
    await runtime.eventStore.close();
  });

  it("takes over an expired lease after restart and records the next attempt", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-workflow-harness-"));
    roots.push(root);
    let now = 1_000;
    const pg = await createPgTestStore("lease-takeover", { now: () => new Date(now) });
    stores.push(pg);
    const firstStore = pg.store;
    let calls = 0;
    const executor: WorkflowStepExecutor = {
      type: "recover",
      version: 1,
      fingerprint,
      async execute() {
        calls += 1;
        return { artifacts: [], output: { recovered: true } };
      },
    };
    const first = new WorkflowHarness({
      eventStore: firstStore,
      artifactStore: new ArtifactStore(join(root, "artifacts")),
      executors: [executor],
      ownerId: "worker-a",
      leaseMs: 1_000,
      heartbeatMs: 300,
      now: () => new Date(now),
    });
    await first.start({
      id: "workflow-1",
      mode: "simulate",
      steps: [{ id: "round", type: "recover", version: 1, input: {}, requiresReview: false }],
    });
    expect(await firstStore.claim("workflow-1", "worker-a", 1_000)).toBe(true);
    await firstStore.append("workflow-1", await firstStore.version("workflow-1"), [
      { type: "workflow.started", data: {} },
      { type: "step.started", data: { stepId: "round", attempt: 1, fingerprint: fingerprint({}) } },
    ]);
    await firstStore.close();

    now = 2_001;
    const reopenedStore = pg.reopen({ now: () => new Date(now) });
    const reopened = new WorkflowHarness({
      eventStore: reopenedStore,
      artifactStore: new ArtifactStore(join(root, "artifacts")),
      executors: [executor],
      ownerId: "worker-b",
      leaseMs: 1_000,
      heartbeatMs: 300,
      now: () => new Date(now),
    });
    await reopened.runNext("workflow-1");

    expect(calls).toBe(1);
    expect(await reopened.status("workflow-1")).toMatchObject({
      status: "succeeded",
      steps: [{ attempt: 2, status: "confirmed" }],
    });
    await reopenedStore.close();
  });

  it("reuses a verified output event after a crash without calling the executor again", async () => {
    let calls = 0;
    const executor: WorkflowStepExecutor = {
      type: "reuse",
      version: 1,
      fingerprint,
      async execute() {
        calls += 1;
        return { artifacts: [], output: { unexpected: true } };
      },
    };
    const { eventStore, harness } = await makeRuntime([executor]);
    await harness.start({
      id: "workflow-1",
      mode: "seed",
      steps: [{ id: "cluster", type: "reuse", version: 1, input: { batch: 1 }, requiresReview: false }],
    });
    await eventStore.append("workflow-1", await eventStore.version("workflow-1"), [
      { type: "workflow.started", data: {} },
      { type: "step.started", data: { stepId: "cluster", attempt: 1, fingerprint: fingerprint({ batch: 1 }) } },
      {
        type: "step.output-written",
        data: { stepId: "cluster", artifacts: [], output: { recovered: true }, usage: { tokens: 0, costUsd: 0 } },
      },
    ]);

    await harness.runNext("workflow-1");

    expect(calls).toBe(0);
    expect(await harness.status("workflow-1")).toMatchObject({
      status: "succeeded",
      steps: [{ attempt: 1, status: "confirmed", output: { recovered: true } }],
    });
    await eventStore.close();
  });

  it.each([{pendingEffects:true},{agentSync:{ok:false,error:'旧档案待补'}}])('retries pending effects after pause/resume without reusing an incomplete output: %j',async pending=>{
    let calls=0,paidCalls=0;
    let savedProse:string|undefined;
    const executor:WorkflowStepExecutor={type:'pending-effects',version:1,fingerprint,async execute(){
      calls++;
      if(!savedProse) {paidCalls++;savedProse='已经付费并保存的正文';}
      return {artifacts:[],output:{content:savedProse,...(calls===1?pending:{agentSync:{ok:true}})}};
    }};
    const runtime=await makeRuntime([executor]);
    await runtime.harness.start({id:'pending-workflow',mode:'write',steps:[{id:'chapter_write-1',type:executor.type,version:1,input:{bookId:'book',chapterNumber:1},requiresReview:true}]});
    const initial=await runtime.harness.runNext('pending-workflow');
    expect(initial.status).toBe('awaiting_review');
    expect(initial.steps[0]?.output).toMatchObject({content:savedProse,...pending});
    await runtime.harness.pause('pending-workflow');
    await runtime.harness.resume('pending-workflow');
    const reopened=new WorkflowHarness({eventStore:runtime.eventStore,artifactStore:runtime.artifactStore,executors:[executor]});
    const repaired=await reopened.runNext('pending-workflow');
    expect(calls).toBe(2);
    expect(paidCalls).toBe(1);
    expect(repaired).toMatchObject({status:'awaiting_review',currentStepId:'chapter_write-1',steps:[{attempt:2,output:{content:savedProse,agentSync:{ok:true}}}]});
    const events=await runtime.eventStore.read('pending-workflow');
    expect(events.filter(event=>['step.rejected','step.stale','step.revised'].includes(event.type))).toEqual([]);
    expect(events.filter(event=>event.type==='step.output-written')).toHaveLength(2);
    await runtime.harness.review('pending-workflow','chapter_write-1',{decision:'confirm'});
    expect((await runtime.harness.status('pending-workflow')).status).toBe('succeeded');
    await runtime.eventStore.close();
  });

  it("rejects unpriced reasons without cost status before committing output", async () => {
    const executor: WorkflowStepExecutor = {
      type: "malformed-usage",
      version: 1,
      fingerprint,
      async execute() {
        return { artifacts: [], output: {} };
      },
    };
    const { eventStore, harness } = await makeRuntime([executor]);
    await harness.start({
      id: "workflow-malformed-usage",
      mode: "write",
      steps: [{ id: "draft", type: "malformed-usage", version: 1, input: {}, requiresReview: false }],
    });
    await expect(eventStore.append("workflow-malformed-usage", await eventStore.version("workflow-malformed-usage"), [
      { type: "workflow.started", data: {} },
      { type: "step.started", data: { stepId: "draft", attempt: 1, fingerprint: fingerprint({}) } },
      {
        type: "step.output-written",
        data: {
          stepId: "draft",
          artifacts: [],
          output: {},
          usage: {
            tokens: 1,
            costUsd: 0,
            unpricedCostReasons: ["custom_gateway_pricing_unavailable"],
          },
        },
      },
    ])).rejects.toThrow(/unpricedCostReasons.*costStatus/i);
    expect((await harness.status("workflow-malformed-usage")).status).toBe("queued");
    await eventStore.close();
  });

  it("persists rejection feedback and retries only after an explicit resume", async () => {
    let calls = 0;
    const executor: WorkflowStepExecutor = {
      type: "reviewed",
      version: 1,
      fingerprint,
      async execute() {
        calls += 1;
        return { artifacts: [], output: { revision: calls } };
      },
    };
    const { eventStore, harness } = await makeRuntime([executor]);
    await harness.start({
      id: "workflow-1",
      mode: "deconstruct",
      steps: [{ id: "outline", type: "reviewed", version: 1, input: {}, requiresReview: true }],
    });
    await harness.runNext("workflow-1");
    await harness.review("workflow-1", "outline", { decision: "reject", feedback: "补足因果链" });

    expect(await harness.status("workflow-1")).toMatchObject({
      status: "paused",
      steps: [{ status: "rejected", reviewFeedback: "补足因果链" }],
    });
    await expect(harness.runNext("workflow-1")).rejects.toThrow(/paused/);
    await harness.resume("workflow-1");
    await harness.runNext("workflow-1");
    await harness.review("workflow-1", "outline", { decision: "confirm" });

    expect(calls).toBe(2);
    expect(await harness.status("workflow-1")).toMatchObject({
      status: "succeeded",
      steps: [{ status: "confirmed", attempt: 2 }],
    });
    await eventStore.close();
  });



  it("rejects an artifact reference owned by another workflow", async () => {
    const executor: WorkflowStepExecutor = {
      type: "foreign-artifact",
      version: 1,
      fingerprint,
      async execute(context) {
        const artifact = await context.artifacts.write({
          workflowId: context.workflowId,
          stepId: context.stepId,
          artifactId: "artifact-1",
          kind: "test",
          schemaVersion: 1,
          relativePath: "output.txt",
          content: "real bytes",
        });
        return { artifacts: [{ ...artifact, workflowId: `${WF_ID}-workflow-2` }], output: {} };
      },
    };
    const { eventStore, harness } = await makeRuntime([executor]);
    await harness.start({
      id: "workflow-1",
      mode: "write",
      steps: [{ id: "draft", type: "foreign-artifact", version: 1, input: {}, requiresReview: false }],
    });

    await expect(harness.runNext("workflow-1")).rejects.toThrow(/invalid artifact digest/);
    expect(await harness.status("workflow-1")).toMatchObject({
      status: "failed",
      steps: [{ status: "failed", attempt: 1 }],
    });
    await eventStore.close();
  });


  it("preserves unpriced output and allows later steps across restart", async () => {
    let calls = 0;
    const executor: WorkflowStepExecutor = {
      type: "unpriced",
      version: 1,
      fingerprint,
      async execute(context) {
        calls += 1;
        const artifact = await context.artifacts.write({
          workflowId: context.workflowId,
          stepId: context.stepId,
          artifactId: `${context.stepId}-output`,
          kind: "test-output",
          schemaVersion: 1,
          relativePath: `${context.stepId}.json`,
          content: "preserved\n",
        });
        return {
          artifacts: [artifact],
          output: { draft: "preserved" },
          usage: {
            tokens: 21,
            costUsd: 0,
            costStatus: "unpriced",
            unpricedCostReasons: ["custom_gateway_pricing_unavailable"],
          },
        };
      },
    };
    const runtime = await makeRuntime([executor]);
    await runtime.harness.start({
      id: "workflow-unpriced",
      mode: "write",
      steps: [
        { id: "draft", type: "unpriced", version: 1, input: {}, requiresReview: false },
        { id: "publish", type: "unpriced", version: 1, input: {}, requiresReview: false },
      ],
    });

    await runtime.harness.runNext("workflow-unpriced");
    const afterFirst = await runtime.harness.status("workflow-unpriced");
    // unpriced 不阻塞:步骤完成,usage 记录但流程继续。
    expect(afterFirst).not.toMatchObject({ status: "budget_exhausted" });
    expect(afterFirst.steps[0]).toMatchObject({
      status: "confirmed",
      output: { draft: "preserved" },
      usage: {
        costStatus: "unpriced",
        unpricedCostReasons: ["custom_gateway_pricing_unavailable"],
      },
    });
    expect(await runtime.artifactStore.verify(afterFirst.steps[0]!.artifacts[0]!)).toBe(true);
    await runtime.eventStore.close();

    const reopenedStore = runtime.pg.reopen();
    const reopened = new WorkflowHarness({
      eventStore: reopenedStore,
      artifactStore: runtime.artifactStore,
      executors: [executor],
    });
    expect(await reopened.status("workflow-unpriced")).not.toMatchObject({ status: "budget_exhausted" });
    await reopened.runNext("workflow-unpriced");
    // 第二个步骤也执行(publish),不因 unpriced 被拦。
    expect(calls).toBe(2);
    await reopenedStore.close();
  });








  it.each([
    [{ leaseMs: 0 }],
    [{ leaseMs: 1.5 }],
    [{ heartbeatMs: 0 }],
    [{ heartbeatMs: 1.5 }],
  ])("rejects invalid worker timing options %j", async (timing) => {
    const root = await mkdtemp(join(tmpdir(), "skoob-workflow-harness-"));
    roots.push(root);
    const eventStore = (await createPgTestStore("timing")).store;

    expect(() => new WorkflowHarness({
      eventStore,
      artifactStore: new ArtifactStore(join(root, "artifacts")),
      executors: [],
      ...timing,
    })).toThrow(/leaseMs|heartbeatMs/);
    await eventStore.close();
  });

  it("pauses on a confirmed revision, marks downstream steps stale, and resumes them", async () => {
    let calls = 0;
    const executor: WorkflowStepExecutor = {
      type: "revision-aware",
      version: 1,
      fingerprint,
      async execute() {
        calls += 1;
        return { artifacts: [], output: { calls } };
      },
    };
    const { eventStore, harness } = await makeRuntime([executor]);
    await harness.start({
      id: "workflow-1",
      mode: "write",
      steps: [
        { id: "foundation", type: "revision-aware", version: 1, input: { step: 1 }, requiresReview: false },
        { id: "chapter", type: "revision-aware", version: 1, input: { step: 2 }, requiresReview: false },
      ],
    });
    await harness.runNext("workflow-1");
    expect((await harness.status("workflow-1")).steps[0]?.status).toBe("confirmed");
    await harness.runNext("workflow-1");
    expect((await harness.status("workflow-1")).status).toBe("succeeded");

    await harness.revise("workflow-1", "foundation", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(await harness.status("workflow-1")).toMatchObject({
      status: "paused",
      steps: [
        { id: "foundation", status: "confirmed" },
        { id: "chapter", status: "stale" },
      ],
    });
    // 作废 = 旧稿删除：下游基于旧产出重跑，作废期间不得再暴露旧 output。
    const afterRevise = await harness.status("workflow-1");
    expect(afterRevise.steps.find((step) => step.id === "chapter")?.output ?? null).toBeNull();
    await harness.resume("workflow-1");
    await harness.runNext("workflow-1");

    expect(calls).toBe(3);
    expect((await harness.status("workflow-1")).status).toBe("succeeded");
    await eventStore.close();
  });

});
