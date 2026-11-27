import { describe, expect, it, vi } from "vitest";
import { TianwangWorker } from "./tianwang-worker.js";
import { WorkflowBusyError } from "@skoob/core";

describe("Tianwang worker", () => {
  it("observes an already active workflow again without reporting it as failed", async () => {
    const onError = vi.fn();
    const runNext = vi.fn().mockRejectedValueOnce(new WorkflowBusyError("already active")).mockResolvedValue(undefined);
    const worker = new TianwangWorker({ pollIntervalMs: 1000, onError, runtime: {
      listWorkflowIds: async () => ["active"],
      classifyWorkflow: async () => ({ supported: true, status: "running" }), runNext,
    } });
    try {
      await worker.tick(); await worker.tick();
      expect(runNext).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();
    } finally { await worker.close(); }
  });
  it("bounds active work and refills a free slot without waiting for the slowest workflow", async () => {
    const releases = new Map<string, () => void>();
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    const done = new Set<string>();
    const ids = Array.from({ length: 20 }, (_, i) => `job-${i}`);
    const worker = new TianwangWorker({
      concurrency: 4,
      pollIntervalMs: 10_000,
      runtime: {
        listWorkflowIds: async () => ids,
        classifyWorkflow: async (id) => ({ supported: true, status: done.has(id) ? "completed" : "queued" }),
        runNext: async (id) => {
          started.push(id);
          peak = Math.max(peak, ++active);
          await new Promise<void>((resolve) => releases.set(id, resolve));
          active--;
          done.add(id);
        },
      },
    });
    const ticking = worker.tick();
    try {
      await vi.waitFor(() => expect(started.length).toBeGreaterThanOrEqual(4));
      expect(peak).toBe(4);
      releases.get("job-0")!();
      await vi.waitFor(() => expect(started).toContain("job-4"));
      expect(done.has("job-1")).toBe(false);
      expect(peak).toBe(4);
    } finally {
      const closing = worker.close();
      for (const release of releases.values()) release();
      await Promise.all([ticking, closing]);
    }
  });

  it("fresh-classifies supported queued/running workflows and keeps ticks single-flight", async () => {
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const runNext = vi.fn(async (workflowId: string) => {
      if (workflowId === "queued") await blocked;
    });
    const worker = new TianwangWorker({
      runtime: {
        listWorkflowIds: async () => ["queued", "review", "unsupported", "running"],
        async classifyWorkflow(workflowId) {
          if (workflowId === "unsupported") return undefined;
          return {
            supported: true,
            status: workflowId === "review" ? "awaiting_review" : workflowId,
          } as const;
        },
        runNext,
      },
      pollIntervalMs: 10_000,
    });

    const first = worker.tick();
    const second = worker.tick();
    // 分类现在是异步的（事件日志在 Postgres），要多让出几轮微任务才轮到
    // runNext 被调用；原来一个 Promise.resolve() 是踩着同步实现的时序写的。
    await vi.waitFor(() => expect(runNext).toHaveBeenCalledTimes(2));
    expect(runNext).toHaveBeenCalledWith("queued");
    expect(runNext).toHaveBeenCalledWith("running");
    release?.();
    await Promise.all([first, second]);
  });

  it("waits for in-flight durable work before close resolves", async () => {
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const worker = new TianwangWorker({
      runtime: {
        listWorkflowIds: async () => ["queued"],
        classifyWorkflow: async () => ({ supported: true, status: "queued" }),
        async runNext() { await blocked; },
      },
      pollIntervalMs: 10_000,
    });

    const ticking = worker.tick();
    let closed = false;
    const closing = worker.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    release?.();
    await Promise.all([ticking, closing]);
    expect(closed).toBe(true);
  });

  it("reports one workflow failure without starving other runnable workflows", async () => {
    const completed: string[] = [];
    const errors: string[] = [];
    const worker = new TianwangWorker({
      runtime: {
        listWorkflowIds: async () => ["failed-call", "healthy"],
        classifyWorkflow: async () => ({ supported: true, status: "queued" }),
        async runNext(workflowId) {
          if (workflowId === "failed-call") throw new Error("provider unavailable");
          completed.push(workflowId);
        },
      },
      pollIntervalMs: 10_000,
      onError(error, workflowId) { errors.push(`${workflowId}:${error.message}`); },
    });

    await worker.tick();

    expect(completed).toEqual(["healthy"]);
    expect(errors).toEqual(["failed-call:provider unavailable"]);
  });
});
