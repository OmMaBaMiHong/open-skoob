import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "../workflow/artifact-store.js";
import type { WorkflowStepExecutor } from "../workflow/contracts.js";
import { createPgTestStore, hasTestDatabase, type PgTestStore } from "./helpers/pg-store.js";
import { WorkflowHarness } from "../workflow/harness.js";
import { readWorkflowPlan } from "../workflow/projection.js";


const roots: string[] = [];
const stores: PgTestStore[] = [];
const BUDGET = {
  maxAttemptsPerStep: 3,
  maxDurationMs: 60_000,
  maxTokens: 10_000,
  maxCostUsd: 10,
} as const;

function fingerprint(input: Readonly<Record<string, unknown>>): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

async function runtime(executors: ReadonlyArray<WorkflowStepExecutor>) {
  const root = await mkdtemp(join(tmpdir(), "skoob-workflow-continuation-"));
  roots.push(root);
  const artifactStore = new ArtifactStore(join(root, "artifacts"));
  const pg = await createPgTestStore("continuation");
  stores.push(pg);
  const harness = new WorkflowHarness({ eventStore: pg.store, artifactStore, executors });
  return { root, pg, artifactStore, eventStore: pg.store, harness };
}

function terminalExecutor(): WorkflowStepExecutor {
  return {
    type: "terminal",
    version: 1,
    fingerprint,
    async execute() {
      return { artifacts: [], output: { finalized: true }, usage: { tokens: 0, costUsd: 0 } };
    },
  };
}

// 事件存储在 Postgres：续接步骤的写入是事务性的，假对象测不出「部分写入」。
describe.runIf(hasTestDatabase)("Workflow controlled continuation", () => {
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
    await Promise.all(stores.splice(0).map((s) => s.cleanup()));
  });


  it("rejects a continuation with an unknown executor without persisting partial output or steps", async () => {
    const expand: WorkflowStepExecutor = {
      type: "expand-invalid",
      version: 1,
      fingerprint,
      async execute() {
        return {
          artifacts: [],
          output: { expanded: true },
          continuation: {
            beforeStepId: "finalize",
            steps: [{
              id: "unknown-step",
              type: "missing-executor",
              version: 1,
              input: {},
              requiresReview: false,
            }],
          },
        };
      },
    };
    const current = await runtime([expand, terminalExecutor()]);
    await current.harness.start({
      id: "workflow-invalid",
      mode: "index",
      budget: BUDGET,
      steps: [
        { id: "expand", type: expand.type, version: 1, input: {}, requiresReview: false },
        { id: "finalize", type: "terminal", version: 1, input: {}, requiresReview: false },
      ],
    });

    await expect(current.harness.runNext("workflow-invalid")).rejects.toThrow(/missing-executor@1/u);
    const events = await current.eventStore.read("workflow-invalid");
    expect(events.some((event) => event.type === "step.output-written")).toBe(false);
    expect(events.some((event) => event.type === "workflow.steps-inserted")).toBe(false);
    expect((await current.harness.status("workflow-invalid")).steps.map((step) => step.id)).toEqual([
      "expand",
      "finalize",
    ]);
    await current.eventStore.close();
  });

  /* 重跑一个步骤时执行器会照常再提一次「下一步」，而上次执行早已把它插进计划。
     这是幂等重跑，不是错误：跳过已存在的，别把整条编排打成 failed。 */
  it("skips continuation steps already in the plan instead of failing the workflow", async () => {
    const expand: WorkflowStepExecutor = {
      type: "expand-duplicate",
      version: 1,
      fingerprint,
      async execute() {
        return {
          artifacts: [],
          output: { expanded: true },
          continuation: {
            beforeStepId: "finalize",
            steps: [{
              id: "finalize",
              type: "terminal",
              version: 1,
              input: {},
              requiresReview: false,
            }],
          },
        };
      },
    };
    const current = await runtime([expand, terminalExecutor()]);
    await current.harness.start({
      id: "workflow-duplicate",
      mode: "index",
      budget: BUDGET,
      steps: [
        { id: "expand", type: expand.type, version: 1, input: {}, requiresReview: false },
        { id: "finalize", type: "terminal", version: 1, input: {}, requiresReview: false },
      ],
    });

    await current.harness.runNext("workflow-duplicate");
    const events = await current.eventStore.read("workflow-duplicate");
    // 本步照常完成，但一个已存在的步骤不会被再插一次。
    expect(events.some((event) => event.type === "step.output-written")).toBe(true);
    expect(events.some((event) => event.type === "workflow.steps-inserted")).toBe(false);
    expect((await current.harness.status("workflow-duplicate")).steps.map((step) => step.id)).toEqual([
      "expand",
      "finalize",
    ]);
    await current.eventStore.close();
  });

  /* 一半新一半旧：只插新的那一个，旧的跳过（重跑到卷末时就是这个形状）。 */
  it("inserts only the continuation steps that are not already planned", async () => {
    const expand: WorkflowStepExecutor = {
      type: "expand-partial-duplicate",
      version: 1,
      fingerprint,
      async execute() {
        return {
          artifacts: [],
          output: { expanded: true },
          continuation: {
            beforeStepId: "finalize",
            steps: [
              { id: "expand", type: "expand-partial-duplicate", version: 1, input: {}, requiresReview: false },
              { id: "inserted", type: "terminal", version: 1, input: {}, requiresReview: false },
            ],
          },
        };
      },
    };
    const current = await runtime([expand, terminalExecutor()]);
    await current.harness.start({
      id: "workflow-partial-duplicate",
      mode: "index",
      budget: BUDGET,
      steps: [
        { id: "expand", type: expand.type, version: 1, input: {}, requiresReview: false },
        { id: "finalize", type: "terminal", version: 1, input: {}, requiresReview: false },
      ],
    });

    await current.harness.runNext("workflow-partial-duplicate");
    expect((await current.harness.status("workflow-partial-duplicate")).steps.map((step) => step.id)).toEqual([
      "expand",
      "inserted",
      "finalize",
    ]);
    await current.eventStore.close();
  });

  it("rejects insertion before a non-pending anchor without persisting partial output", async () => {
    const expand: WorkflowStepExecutor = {
      type: "expand-started-anchor",
      version: 1,
      fingerprint,
      async execute() {
        return {
          artifacts: [],
          output: { expanded: true },
          continuation: {
            beforeStepId: "finalize",
            steps: [{
              id: "node-scene-1",
              type: "terminal",
              version: 1,
              input: {},
              requiresReview: false,
            }],
          },
        };
      },
    };
    const current = await runtime([expand, terminalExecutor()]);
    await current.harness.start({
      id: "workflow-started-anchor",
      mode: "index",
      budget: BUDGET,
      steps: [
        { id: "expand", type: expand.type, version: 1, input: {}, requiresReview: false },
        { id: "finalize", type: "terminal", version: 1, input: {}, requiresReview: false },
      ],
    });
    await current.eventStore.append(
      "workflow-started-anchor",
      await current.eventStore.version("workflow-started-anchor"),
      [{
        type: "step.started",
        data: { stepId: "finalize", attempt: 1, fingerprint: fingerprint({}) },
      }],
    );

    await expect(current.harness.runNext("workflow-started-anchor")).rejects.toThrow(/anchor.*pending/i);
    expect((await current.eventStore.read("workflow-started-anchor")).some(
      (event) => event.type === "step.output-written" || event.type === "workflow.steps-inserted",
    )).toBe(false);
    await current.eventStore.close();
  });

  it("rejects a malformed insertion before persisting it", async () => {
    const current = await runtime([terminalExecutor()]);
    await current.harness.start({
      id: "workflow-malformed",
      mode: "index",
      budget: BUDGET,
      steps: [{ id: "finalize", type: "terminal", version: 1, input: {}, requiresReview: false }],
    });
    await expect(current.eventStore.append(
      "workflow-malformed",
      await current.eventStore.version("workflow-malformed"),
      [{ type: "workflow.steps-inserted", data: { beforeStepId: "finalize", steps: [] } }],
    )).rejects.toThrow(/invalid inserted steps/i);

    const events = await current.eventStore.read("workflow-malformed");
    expect(readWorkflowPlan(events).steps).toHaveLength(1);
    expect((await current.harness.status("workflow-malformed")).status).toBe("queued");
    await current.eventStore.close();
  });
});
