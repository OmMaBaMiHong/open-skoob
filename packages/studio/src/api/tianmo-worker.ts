export interface TianmoWorkerSchedule {
  readonly id: string;
}

/* 队列迁 Postgres 之后全部异步（见 @skoob/core/db 的 tianmo-schedule-store）。 */
export interface TianmoWorkerStore {
  readRun(runId: string): Promise<{ readonly status: string; readonly leaseOwner?: string; readonly checkpoint: Readonly<Record<string, unknown>> } | undefined>;
  failRun(
    runId: string,
    ownerId: string,
    checkpoint: Readonly<Record<string, unknown>>,
    error: string,
    options?: { readonly retryable?: boolean },
  ): Promise<void>;
  ownsActiveLease(runId: string, ownerId: string): Promise<boolean>;
  renewLease(runId: string, ownerId: string, leaseMs: number): Promise<boolean>;
}

export interface TianmoWorkerClaim<TSchedule extends TianmoWorkerSchedule> {
  readonly schedule: TSchedule;
  readonly runId: string;
}

/* 调度器要的存储比 worker 自己用的宽（它还要读计划、入队），所以这里用
   逆变位置上的 `any`：worker 不关心那些方法，只负责把 store 原样递过去。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface TianmoWorkerScheduler<TStore, TSchedule extends TianmoWorkerSchedule> {
  claimRetryableRuns(store: TStore, ownerId: string, leaseMs: number): Promise<ReadonlyArray<TianmoWorkerClaim<TSchedule>>>;
  enqueueDueRuns(store: TStore, ownerId: string, leaseMs: number): Promise<ReadonlyArray<TianmoWorkerClaim<TSchedule>>>;
}

export interface TianmoWorkerService<TSchedule extends TianmoWorkerSchedule> {
  execute(input: {
    readonly runId: string;
    readonly ownerId: string;
    readonly schedule: TSchedule;
    readonly genre: string;
    readonly constraints: ReadonlyArray<string>;
    readonly protectedTerms: ReadonlyArray<string>;
    readonly directionSkills?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly body: string }>;
    readonly maxTokens: number;
    readonly maxDurationMs: number;
    readonly signal: AbortSignal;
  }): Promise<unknown>;
}

export interface TianmoWorkerRunInput {
  readonly genre: string;
  readonly constraints: ReadonlyArray<string>;
  readonly protectedTerms: ReadonlyArray<string>;
  readonly directionSkills?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly body: string }>;
  readonly maxTokens: number;
  readonly maxDurationMs: number;
}

export interface TianmoWorkerOptions<TStore extends TianmoWorkerStore, TSchedule extends TianmoWorkerSchedule> {
  readonly store: TStore;
  readonly scheduler: TianmoWorkerScheduler<TStore, TSchedule>;
  readonly service: TianmoWorkerService<TSchedule>;
  readonly ownerId: string;
  readonly leaseMs: number;
  readonly pollIntervalMs: number;
  resolveRunInput(schedule: TSchedule, runId: string): Promise<TianmoWorkerRunInput>;
  readonly onError?: (error: Error, runId: string) => void;
}

export class TianmoWorker<TStore extends TianmoWorkerStore, TSchedule extends TianmoWorkerSchedule> {
  private readonly options: TianmoWorkerOptions<TStore, TSchedule>;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private abortController = new AbortController();

  constructor(options: TianmoWorkerOptions<TStore, TSchedule>) {
    if (!Number.isInteger(options.leaseMs) || options.leaseMs < 1) throw new Error("Tianmo worker leaseMs must be positive.");
    if (!Number.isInteger(options.pollIntervalMs) || options.pollIntervalMs < 1) throw new Error("Tianmo worker pollIntervalMs must be positive.");
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.timer) return;
    this.abortController = new AbortController();
    await this.tick();
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => this.options.onError?.(asError(error), "worker"));
    }, this.options.pollIntervalMs);
  }

  stop(): void {
    this.abortController.abort(new Error("Tianmo worker stopped."));
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const execution = this.runDueWork().finally(() => {
      if (this.inFlight === execution) this.inFlight = undefined;
    });
    this.inFlight = execution;
    return execution;
  }

  private async runDueWork(): Promise<void> {
    /* 顺序跑，不并发：两边都会去抢同一批运行，同时发出去只是让它们互相抢空。 */
    const retryable = await this.options.scheduler.claimRetryableRuns(
      this.options.store,
      this.options.ownerId,
      this.options.leaseMs,
    );
    const due = await this.options.scheduler.enqueueDueRuns(
      this.options.store,
      this.options.ownerId,
      this.options.leaseMs,
    );
    await Promise.all([...retryable, ...due].map((claimed) => this.executeClaim(claimed)));
  }

  private async executeClaim(claimed: TianmoWorkerClaim<TSchedule>): Promise<void> {
    const runAbort = new AbortController();
    /* 续租心跳。续租现在要走网络，回调里 await；失败（含续租本身报错）一律
       当作「租约没了」中止本次运行 —— 继续跑下去只会和接手的人打架。 */
    const heartbeat = setInterval(() => {
      void this.options.store.renewLease(claimed.runId, this.options.ownerId, this.options.leaseMs)
        .then((held) => {
          if (!held) runAbort.abort(new Error(`Tianmo worker lost lease for ${claimed.runId}.`));
        })
        .catch((error: unknown) => {
          runAbort.abort(new Error(`Tianmo worker could not renew lease for ${claimed.runId}: ${asError(error).message}`));
        });
    }, Math.max(1, Math.floor(this.options.leaseMs / 2)));
    try {
      const input = await this.options.resolveRunInput(claimed.schedule, claimed.runId);
      await this.options.service.execute({
        runId: claimed.runId,
        ownerId: this.options.ownerId,
        schedule: claimed.schedule,
        genre: input.genre,
        constraints: input.constraints,
        protectedTerms: input.protectedTerms,
        ...(input.directionSkills ? { directionSkills: input.directionSkills } : {}),
        maxTokens: input.maxTokens,
        maxDurationMs: input.maxDurationMs,
        signal: AbortSignal.any([this.abortController.signal, runAbort.signal]),
      });
    } catch (error) {
      const failure = asError(error);
      const run = await this.options.store.readRun(claimed.runId).catch(() => undefined);
      if (run?.status === "running"
        && await this.options.store.ownsActiveLease(claimed.runId, this.options.ownerId).catch(() => false)) {
        await this.options.store.failRun(claimed.runId, this.options.ownerId, run.checkpoint, failure.message)
          .catch(() => undefined);
      }
      this.options.onError?.(failure, claimed.runId);
    } finally {
      clearInterval(heartbeat);
    }
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
