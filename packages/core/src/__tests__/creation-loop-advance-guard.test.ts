import { describe, expect, it } from "vitest";
import type { WorkflowSnapshot, WorkflowStatus } from "../workflow/contracts.js";
import type { WorkflowHarness, WorkflowRunOptions } from "../workflow/harness.js";
import {
  ADVANCE_STOP_STATUSES,
  AdvanceIterationLimitError,
  CreationLoopAbortError,
  CreationLoopService,
  defaultAdvanceGuard,
  type AdvanceGuard,
} from "../creation-loop/service.js";

const LOOP_ID = "loop-advance-guard";

/**
 * 推进控制回归：显式次数、终态、取消及自定义谓词；默认没有次数上限。
 */

function snapshotWith(status: WorkflowStatus | string): WorkflowSnapshot {
  return {
    workflowId: LOOP_ID,
    mode: "write",
    createdAt: "2024-01-01T00:00:00.000Z",
    version: 1,
    status: status as WorkflowStatus,
    budget: {
      maxAttemptsPerStep: 3,
      maxDurationMs: 3_600_000,
      maxTokens: 200_000,
      maxCostUsd: 50,
      usedTokens: 0,
      usedCostUsd: 0,
      exhaustedReason: null,
    },
    currentStepId: "intent",
    steps: [],
  };
}

interface FakeHarnessOptions {
  /** status() 返回的状态,默认 queued(可推进)。 */
  readonly initialStatus?: WorkflowStatus | string;
  /** runNext() 返回的状态,默认 running(模拟推不动的死循环输入)。 */
  readonly runNextStatus?: WorkflowStatus | string;
  /** 每次 runNext 调用后的副作用(用于在推进途中触发 abort)。 */
  readonly onRunNext?: (callCount: number) => void;
}

interface FakeHarness {
  readonly harness: WorkflowHarness;
  /** runNext 被调用的次数——死循环与否的直接证据。 */
  runNextCalls: number;
  /** runNext 收到的 signal,用于验证透传。 */
  readonly seenSignals: Array<AbortSignal | undefined>;
}

function createFakeHarness(options: FakeHarnessOptions = {}): FakeHarness {
  const initialStatus = options.initialStatus ?? "queued";
  const runNextStatus = options.runNextStatus ?? "running";
  const state: FakeHarness = {
    runNextCalls: 0,
    seenSignals: [],
    harness: undefined as unknown as WorkflowHarness,
  };
  const harness = {
    async start(): Promise<WorkflowSnapshot> {
      return snapshotWith(initialStatus);
    },
    status(): WorkflowSnapshot {
      return snapshotWith(state.runNextCalls ? runNextStatus : initialStatus);
    },
    // 关键:永不抛异常、永远返回 running —— 旧实现在此输入下会无限循环。
    async runNext(_loopId: string, runOptions?: WorkflowRunOptions): Promise<WorkflowSnapshot> {
      state.runNextCalls += 1;
      state.seenSignals.push(runOptions?.signal);
      options.onRunNext?.(state.runNextCalls);
      return snapshotWith(runNextStatus);
    },
    async pause(): Promise<WorkflowSnapshot> {
      return snapshotWith("paused");
    },
    async resume(): Promise<WorkflowSnapshot> {
      return snapshotWith("queued");
    },
    async cancel(): Promise<WorkflowSnapshot> {
      return snapshotWith("cancelled");
    },
    async review(): Promise<WorkflowSnapshot> {
      return snapshotWith("running");
    },
    async revise(): Promise<WorkflowSnapshot> {
      return snapshotWith("paused");
    },
  };
  // WorkflowHarness 是具体类而非接口,这里只 mock advance 依赖的方法。
  (state as { harness: WorkflowHarness }).harness = harness as unknown as WorkflowHarness;
  return state;
}

describe("CreationLoopService.advance 推进控制", () => {
  it("T1b: 触顶错误带上 loopId / maxIterations / 稳定错误码,便于上层广播失败", async () => {
    const fake = createFakeHarness();
    const service = new CreationLoopService(fake.harness);

    const error = await service.advance(LOOP_ID, { maxIterations: 3 }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdvanceIterationLimitError);
    expect(error).toMatchObject({
      code: "CREATION_LOOP_ADVANCE_ITERATION_LIMIT",
      loopId: LOOP_ID,
      maxIterations: 3,
    });
    expect((error as Error).message).toMatch(/exceeded 3 iterations/);
  });

  // ---- T2:maxIterations 可配 ----
  it.each([1, 3, 7])("T2: maxIterations=%i 时精确执行该轮数后抛错", async (maxIterations) => {
    const fake = createFakeHarness({ runNextStatus: "running" });
    const service = new CreationLoopService(fake.harness);

    await expect(service.advance(LOOP_ID, { maxIterations })).rejects.toThrow(AdvanceIterationLimitError);
    expect(fake.runNextCalls).toBe(maxIterations);
  });

  it.each([0, -1, 1.5, Number.NaN])("T2b: 拒绝非法 maxIterations=%s 且不调用 runNext", async (maxIterations) => {
    const fake = createFakeHarness();
    const service = new CreationLoopService(fake.harness);

    await expect(service.advance(LOOP_ID, { maxIterations })).rejects.toThrow(/positive integer/);
    expect(fake.runNextCalls).toBe(0);
  });

  // ---- T3:终态 / 闸门态即停,一次 runNext 都不发 ----
  it.each([...ADVANCE_STOP_STATUSES])("T3: 状态为 %s 时立即返回且不调用 runNext", async (status) => {
    const fake = createFakeHarness({ initialStatus: status });
    const service = new CreationLoopService(fake.harness);

    const result = await service.advance(LOOP_ID);

    expect(result.status).toBe(status);
    expect(fake.runNextCalls).toBe(0);
  });

  it("T3b: 默认谓词覆盖的停止集合与文档一致(前后端判据同源)", () => {
    expect([...ADVANCE_STOP_STATUSES].sort()).toEqual([
      "awaiting_review",
      "cancelled",
      "failed",
      "paused",
      "succeeded",
    ]);
    expect(ADVANCE_STOP_STATUSES.has("queued" as WorkflowStatus)).toBe(false);
    expect(ADVANCE_STOP_STATUSES.has("running" as WorkflowStatus)).toBe(false);
    expect(defaultAdvanceGuard(snapshotWith("succeeded"))).toMatchObject({ stop: true, reason: "succeeded" });
    expect(defaultAdvanceGuard(snapshotWith("queued")).stop).toBe(false);
  });

  // ---- T4:非 queued/running 即停(独立于停止谓词的第二道闸)----
  it("T4: 谓词放行但状态既非 queued 也非 running 时,仍立即返回", async () => {
    const neverStop: AdvanceGuard = () => ({ stop: false });
    const fake = createFakeHarness({ initialStatus: "failed" });
    const service = new CreationLoopService(fake.harness);

    const result = await service.advance(LOOP_ID, { guard: neverStop });

    expect(result.status).toBe("failed");
    expect(fake.runNextCalls).toBe(0);
  });

  it("T4b: 未知/越界状态不会被当成可推进态,立即返回", async () => {
    const fake = createFakeHarness({ initialStatus: "reviewing" });
    const service = new CreationLoopService(fake.harness);

    const result = await service.advance(LOOP_ID);

    expect(result.status).toBe("reviewing");
    expect(fake.runNextCalls).toBe(0);
  });

  it("T4c: 首轮 running,次轮 runNext 落到终态时正常收口,不再多跑", async () => {
    const fake = createFakeHarness({ initialStatus: "queued", runNextStatus: "succeeded" });
    const service = new CreationLoopService(fake.harness);

    const result = await service.advance(LOOP_ID);

    expect(result.status).toBe("succeeded");
    expect(fake.runNextCalls).toBe(1);
  });

  // ---- T5:signal 取消 ----
  it("T5: 进入 advance 前已 abort 时抛 CreationLoopAbortError 且不调用 runNext", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled"));
    const fake = createFakeHarness();
    const service = new CreationLoopService(fake.harness);

    await expect(service.advance(LOOP_ID, { signal: controller.signal }))
      .rejects.toThrow(CreationLoopAbortError);
    expect(fake.runNextCalls).toBe(0);
  });

  it("T5b: 推进途中 abort 时在已执行轮数处停下,不跑满上限", async () => {
    const controller = new AbortController();
    const fake = createFakeHarness({
      runNextStatus: "running",
      onRunNext: (callCount) => {
        if (callCount === 3) controller.abort(new Error("aborted mid-advance"));
      },
    });
    const service = new CreationLoopService(fake.harness);

    const error = await service
      .advance(LOOP_ID, { signal: controller.signal })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CreationLoopAbortError);
    expect(error).toMatchObject({ code: "CREATION_LOOP_ABORTED", loopId: LOOP_ID });
    expect(fake.runNextCalls).toBe(3);
  });

  it("T5c: signal 透传给 runNext,单步可被同一信号中断", async () => {
    const controller = new AbortController();
    const fake = createFakeHarness({
      runNextStatus: "running",
      onRunNext: (callCount) => {
        if (callCount === 2) controller.abort();
      },
    });
    const service = new CreationLoopService(fake.harness);

    await expect(service.advance(LOOP_ID, { signal: controller.signal })).rejects.toThrow(CreationLoopAbortError);
    expect(fake.seenSignals).toHaveLength(2);
    expect(fake.seenSignals.every((signal) => signal === controller.signal)).toBe(true);
  });

  it("T5d: 不传 signal 时不给 runNext 塞空 options(向后兼容旧签名)", async () => {
    const fake = createFakeHarness({ runNextStatus: "succeeded" });
    const service = new CreationLoopService(fake.harness);

    await service.advance(LOOP_ID);

    expect(fake.seenSignals).toEqual([undefined]);
  });

  // ---- T6:guard 可插拔 ----
  it("T6: 自定义谓词恒返回 stop 时立即返回且不调用 runNext", async () => {
    const alwaysStop: AdvanceGuard = () => ({ stop: true, reason: "custom" });
    const fake = createFakeHarness({ initialStatus: "queued" });
    const service = new CreationLoopService(fake.harness);

    const result = await service.advance(LOOP_ID, { guard: alwaysStop });

    expect(result.status).toBe("queued");
    expect(fake.runNextCalls).toBe(0);
  });

  it("T6b: 自定义谓词在第 N 轮命中时精确停在第 N 轮", async () => {
    let seen = 0;
    const stopOnThirdLook: AdvanceGuard = () => {
      seen += 1;
      return { stop: seen >= 3 };
    };
    const fake = createFakeHarness({ runNextStatus: "running" });
    const service = new CreationLoopService(fake.harness);

    const result = await service.advance(LOOP_ID, { guard: stopOnThirdLook, maxIterations: 64 });

    expect(result.status).toBe("running");
    // 第 1、2 轮放行各跑一次 runNext,第 3 轮谓词命中直接返回。
    expect(fake.runNextCalls).toBe(2);
  });

  it("T6c: 谓词优先于状态判断——终态但谓词放行时仍由状态闸拦住,不会无限推进", async () => {
    const neverStop: AdvanceGuard = () => ({ stop: false });
    const fake = createFakeHarness({ initialStatus: "queued", runNextStatus: "cancelled" });
    const service = new CreationLoopService(fake.harness);

    const result = await service.advance(LOOP_ID, { guard: neverStop });

    expect(result.status).toBe("cancelled");
    expect(fake.runNextCalls).toBe(1);
  });
});


it("continues a progressing Plan beyond 256 steps with no default ceiling", async () => {
  const fake = createFakeHarness();
  fake.harness.status = async () => snapshotWith(fake.runNextCalls === 300 ? "succeeded" : "running");
  fake.harness.runNext = async () => {
    fake.runNextCalls++;
    return { ...snapshotWith(fake.runNextCalls === 300 ? "succeeded" : "running"), version: fake.runNextCalls + 1 };
  };
  expect((await new CreationLoopService(fake.harness).advance(LOOP_ID)).status).toBe("succeeded");
  expect(fake.runNextCalls).toBe(300);
});
