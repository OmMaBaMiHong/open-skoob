/**
 * 工作流中断恢复 —— 拆书要跑几小时，中途重启是常态不是意外。
 *
 * 回归（2026-08-29）：进程被 kill 时正在执行的那一步被记成 `step.failed`，
 * 整个 workflow 转 `failed`，而 worker 只跑 queued/running —— 于是**永远不再推进**。
 * 实测拆书跑到 140 步时重启了一次服务，那 140 步的成果就此作废。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { TianwangWorker, type TianwangWorkerRuntime } from "./tianwang-worker.js";

interface FakeState { status: string; consecutiveResumes?: number }

function fakeRuntime(states: Record<string, FakeState>) {
  const resume = vi.fn(async (id: string) => { states[id]!.status = "running"; });
  const runNext = vi.fn(async () => undefined);
  const runtime: TianwangWorkerRuntime = {
    listWorkflowIds: async () => Object.keys(states),
    classifyWorkflow: async (id) => states[id]
      ? { supported: true, status: states[id]!.status, consecutiveResumes: states[id]!.consecutiveResumes ?? 0 }
      : undefined,
    runNext,
    resume,
  };
  return { runtime, resume, runNext };
}

/** 直接驱动一轮扫描（worker 的 tick 是私有的，用 start/stop 触发一次）。 */
async function tickOnce(worker: TianwangWorker): Promise<void> {
  worker.start();
  await new Promise((r) => setTimeout(r, 30));
  await worker.close();
}

beforeEach(() => { vi.restoreAllMocks(); });

describe("被中断的工作流自动恢复", () => {
  it("failed 的工作流会被 resume —— 否则 140 步成果作废", async () => {
    const states = { "deconstruct-a": { status: "failed" } };
    const { runtime, resume } = fakeRuntime(states);
    await tickOnce(new TianwangWorker({ runtime, pollIntervalMs: 5 }));
    expect(resume).toHaveBeenCalledWith("deconstruct-a");
  });

  it("恢复后同一轮就继续推进（状态已变 running）", async () => {
    const states = { "deconstruct-a": { status: "failed" } };
    const { runtime, runNext } = fakeRuntime(states);
    await tickOnce(new TianwangWorker({ runtime, pollIntervalMs: 5 }));
    expect(runNext).toHaveBeenCalledWith("deconstruct-a");
  });

  it("连续自动恢复第 3 次仍可进行", async () => {
    const states = { "deconstruct-a": { status: "failed", consecutiveResumes: 2 } };
    const { runtime, resume } = fakeRuntime(states);
    await tickOnce(new TianwangWorker({ runtime, pollIntervalMs: 5 }));
    expect(resume).toHaveBeenCalledWith("deconstruct-a");
  });

  it.each([3, 5])("连续恢复 %i 次后不再自动恢复，等用户手动重试", async (consecutiveResumes) => {
    const states = { "deconstruct-a": { status: "failed", consecutiveResumes } };
    const { runtime, resume, runNext } = fakeRuntime(states);
    await tickOnce(new TianwangWorker({ runtime, pollIntervalMs: 5 }));
    expect(resume).not.toHaveBeenCalled();
    expect(runNext).not.toHaveBeenCalled();
  });

  it("有过推进（计数归零）就还能恢复 —— 长任务重启多次不该被封", async () => {
    const states = { "deconstruct-a": { status: "failed", consecutiveResumes: 0 } };
    const { runtime, resume } = fakeRuntime(states);
    await tickOnce(new TianwangWorker({ runtime, pollIntervalMs: 5 }));
    expect(resume).toHaveBeenCalledWith("deconstruct-a");
  });

  it("classify 没给 consecutiveResumes 时按 0 处理（老实现/测试桩）", async () => {
    const states = { "deconstruct-a": { status: "failed" } };
    const runtime: TianwangWorkerRuntime = {
      listWorkflowIds: async () => Object.keys(states),
      classifyWorkflow: async (id) => states[id] ? { supported: true, status: states[id]!.status } : undefined,
      runNext: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
    };
    const worker = new TianwangWorker({ runtime, pollIntervalMs: 5 });
    await tickOnce(worker);
    expect(runtime.resume).toHaveBeenCalledWith("deconstruct-a");
  });

  it("succeeded / cancelled 不碰", async () => {
    const states = {
      "a": { status: "succeeded" },
      "b": { status: "cancelled" },
    };
    const { runtime, resume, runNext } = fakeRuntime(states);
    await tickOnce(new TianwangWorker({ runtime, pollIntervalMs: 5 }));
    expect(resume).not.toHaveBeenCalled();
    expect(runNext).not.toHaveBeenCalled();
  });

  it("running 的直接推进，不走恢复", async () => {
    const states = { "a": { status: "running" } };
    const { runtime, resume, runNext } = fakeRuntime(states);
    await tickOnce(new TianwangWorker({ runtime, pollIntervalMs: 5 }));
    expect(resume).not.toHaveBeenCalled();
    expect(runNext).toHaveBeenCalledWith("a");
  });

  it("runtime 不支持 resume 时安全跳过（老实现/测试桩）", async () => {
    const states = { "a": { status: "failed" } };
    const runtime: TianwangWorkerRuntime = {
      listWorkflowIds: async () => Object.keys(states),
      classifyWorkflow: async (id) => states[id]
        ? { supported: true, status: states[id]!.status, consecutiveResumes: 0 } : undefined,
      runNext: vi.fn(async () => undefined),
      // 故意不给 resume
    };
    const worker = new TianwangWorker({ runtime, pollIntervalMs: 5 });
    await expect(tickOnce(worker)).resolves.toBeUndefined();
  });

  it("恢复抛错不影响其他工作流推进", async () => {
    const states = { "bad": { status: "failed" }, "good": { status: "running" } };
    const runNext = vi.fn(async () => undefined);
    const runtime: TianwangWorkerRuntime = {
      listWorkflowIds: async () => Object.keys(states),
      classifyWorkflow: async (id) => states[id]
        ? { supported: true, status: states[id]!.status, consecutiveResumes: 0 } : undefined,
      runNext,
      resume: vi.fn(async () => { throw new Error("已被取消"); }),
    };
    await tickOnce(new TianwangWorker({ runtime, pollIntervalMs: 5 }));
    expect(runNext).toHaveBeenCalledWith("good");
  });
});

/**
 * 恢复回调 —— 让外部状态（书目「拆书中/失败」）跟着工作流走。
 *
 * 回归（2026-08-29）：kill -9 后书目被标成「拆书失败」，worker 随后从断点
 * 续上了，但书目状态没跟着回来——天王模板里永远挂着一本「失败」的书，
 * 而它其实正在跑。
 */
describe("onResumed 回调", () => {
  it("恢复成功后通知调用方", async () => {
    const states = { "deconstruct-a": { status: "failed" } };
    const { runtime } = fakeRuntime(states);
    const onResumed = vi.fn();
    await tickOnce(new TianwangWorker({ runtime, pollIntervalMs: 5, onResumed }));
    expect(onResumed).toHaveBeenCalledWith("deconstruct-a");
  });

  it("恢复抛错时不通知 —— 状态不能凭空翻回「进行中」", async () => {
    const states = { "deconstruct-a": { status: "failed" } };
    const onResumed = vi.fn();
    const runtime: TianwangWorkerRuntime = {
      listWorkflowIds: async () => Object.keys(states),
      classifyWorkflow: async (id) => states[id]
        ? { supported: true, status: states[id]!.status, consecutiveResumes: 0 } : undefined,
      runNext: vi.fn(async () => undefined),
      resume: vi.fn(async () => { throw new Error("已被取消"); }),
    };
    await tickOnce(new TianwangWorker({ runtime, pollIntervalMs: 5, onResumed }));
    expect(onResumed).not.toHaveBeenCalled();
  });

  it("没有失败的工作流时不通知", async () => {
    const states = { "a": { status: "running" } };
    const { runtime } = fakeRuntime(states);
    const onResumed = vi.fn();
    await tickOnce(new TianwangWorker({ runtime, pollIntervalMs: 5, onResumed }));
    expect(onResumed).not.toHaveBeenCalled();
  });
});
