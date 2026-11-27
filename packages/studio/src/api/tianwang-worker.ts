import { backgroundQueue } from "./background-queue.js";
import { runAsUser } from "./auth-context.js";
import { workflowOwnerId } from "@skoob/core/db";
import { AUTOMATIC_RETRY_LIMIT, WorkflowBusyError } from "@skoob/core";

export interface TianwangWorkerClassification {
  readonly supported: true;
  readonly status: string;
  /**
   * 上次成功推进之后，已经连续恢复了几次。
   *
   * 从事件日志推导（最后一个 `step.confirmed` 之后的 `workflow.resumed` 个数），
   * 不另存一份状态——事实已经在日志里，再存一份就会不一致。
   * 省略时按 0 处理（老实现/测试桩）。
   */
  readonly consecutiveResumes?: number;
}

export interface TianwangWorkerRuntime {
  listWorkflowIds(): Promise<ReadonlyArray<string>>;
  listRunnableWorkflowIds?(): Promise<ReadonlyArray<string>>;
  classifyWorkflow(workflowId: string): Promise<TianwangWorkerClassification | undefined>;
  runNext(workflowId: string): Promise<unknown>;
  /** 从断点恢复失败的工作流：只限临时错误，连续最多 AUTOMATIC_RETRY_LIMIT 次。 */
  resume?(workflowId: string): Promise<unknown>;
}

export interface TianwangWorkerOptions {
  readonly runtime: TianwangWorkerRuntime;
  readonly pollIntervalMs: number;
  readonly concurrency?: number;
  readonly onError?: (error: Error, workflowId: string) => void;
  /** 工作流从断点恢复成功（调用方据此把外部状态从「失败」翻回「进行中」）。 */
  readonly onResumed?: (workflowId: string) => void;
}

export class TianwangWorker {
  private readonly options: TianwangWorkerOptions;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private readonly active = new Map<string, Promise<void>>();
  private readonly queued = new Map<string, { run: () => Promise<void>; finish: () => void }>();
  private readonly concurrency: number;
  private closed = false;

  constructor(options: TianwangWorkerOptions) {
    if (!Number.isInteger(options.pollIntervalMs) || options.pollIntervalMs < 1) {
      throw new Error("Tianwang worker pollIntervalMs must be positive.");
    }
    this.concurrency = options.concurrency ?? 4;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1) {
      throw new Error("Tianwang worker concurrency must be positive.");
    }
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error("Tianwang worker is closed.");
    if (this.timer) return;
    void this.poll().catch((error: unknown) => this.options.onError?.(asError(error), "worker"));
    this.timer = setInterval(() => {
      void this.poll().catch((error: unknown) => this.options.onError?.(asError(error), "worker"));
    }, this.options.pollIntervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stop();
    await this.inFlight;
    for (const job of this.queued.values()) job.finish();
    this.queued.clear();
    await Promise.all(this.active.values());
  }

  async tick(): Promise<void> {
    await Promise.all(await this.schedule());
  }

  async poll(): Promise<void> {
    await this.schedule();
  }

  private async schedule(): Promise<Promise<void>[]> {
    if (this.closed) return [];
    if (this.inFlight) { await this.inFlight; return []; }
    const scheduled: Promise<void>[] = [];
    const scan = this.enqueueDueWork(scheduled).finally(() => {
      if (this.inFlight === scan) this.inFlight = undefined;
      this.drain();
    });
    this.inFlight = scan;
    await scan;
    return scheduled;
  }

  private drain(): void {
    while (!this.closed && this.active.size < this.concurrency && this.queued.size > 0) {
      const [id, job] = this.queued.entries().next().value!;
      this.queued.delete(id);
      const execution = backgroundQueue.run(job.run).catch((error: unknown) => {
        // A foreground action or another worker is already advancing this task.
        // Its real state is still running; the next scan observes its progress.
        if (error instanceof WorkflowBusyError) return;
        this.options.onError?.(asError(error), id);
      }).finally(() => {
        this.active.delete(id);
        job.finish();
        this.drain();
      });
      this.active.set(id, execution);
    }
  }

  private async enqueueDueWork(scheduled: Promise<void>[]): Promise<void> {
    const runtime = this.options.runtime;
    for (const workflowId of await (runtime.listRunnableWorkflowIds?.() ?? runtime.listWorkflowIds())) {
      if (this.active.has(workflowId) || this.queued.has(workflowId)) continue;
      const classification = await this.options.runtime.classifyWorkflow(workflowId);
      if (classification?.supported !== true) continue;
      // Transient filtering happens in classifyWorkflow; the streak cap is enforced here too.
      const recover = classification.status === "failed"
        && (classification.consecutiveResumes ?? 0) < AUTOMATIC_RETRY_LIMIT
        && !!this.options.runtime.resume;
      if (!recover && classification.status !== "queued" && classification.status !== "running") continue;
      let finish!: () => void;
      scheduled.push(new Promise<void>((resolve) => { finish = resolve; }));
      this.queued.set(workflowId, {
        finish,
        run: async () => {
          const execute = async () => {
            // Recheck after waiting in the queue: a user may have paused the task.
            let current = await this.options.runtime.classifyWorkflow(workflowId);
            if (current?.status === "failed" && recover) {
              await this.options.runtime.resume!(workflowId);
              this.options.onResumed?.(workflowId);
              current = await this.options.runtime.classifyWorkflow(workflowId);
            }
            if (current?.status === "queued" || current?.status === "running") {
              await this.options.runtime.runNext(workflowId);
            }
          };
          const owner = await workflowOwnerId(workflowId);
          if (owner) await runAsUser(owner, execute);
          else await execute();
        },
      });
    }
  }

}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
