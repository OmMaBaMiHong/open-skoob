/**
 * 内存版队列存储 —— 只给调度算法的用例用。
 *
 * 队列真身在 Postgres（`@skoob/core/db` 的 tianmo-schedule-store），它的
 * **存储语义**（入队幂等、租约抢占、指数退避、事件流）由那边的用例钉死；
 * 这里这份只需要「行为一致到够跑调度策略」—— 补跑 latest/all、并发 skip/allow、
 * 新鲜度截止 —— 那些是引擎自己的算法，不该为了测它们去起一个数据库。
 *
 * ⚠️ 改这里之前先看 core 那份用例：两边语义漂了，这边的绿灯就是假的。
 */
import type { TianmoScheduleStorePort } from "../../store-port.js";
import type { TianmoRun, TianmoRunStatus, TianmoSchedule } from "../../model.js";

export class FakeScheduleStore implements TianmoScheduleStorePort {
  private readonly schedules = new Map<string, TianmoSchedule>();
  private readonly runs = new Map<string, TianmoRun>();
  private seq = 0;

  constructor(private readonly now: () => Date) {}

  /* 夹具用的写入口（不属于端口） */
  upsertSchedule(schedule: TianmoSchedule): void {
    this.schedules.set(schedule.id, schedule);
  }

  async listDueSchedules(at: Date): Promise<ReadonlyArray<TianmoSchedule>> {
    return [...this.schedules.values()]
      .filter((s) => s.enabled && Date.parse(s.nextRunAt) <= at.getTime())
      .sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt) || a.id.localeCompare(b.id));
  }

  async readSchedule(scheduleId: string): Promise<TianmoSchedule | undefined> {
    return this.schedules.get(scheduleId);
  }

  async advanceSchedule(scheduleId: string, nextRunAt: string, lastRunAt: string): Promise<void> {
    const existing = this.schedules.get(scheduleId);
    if (!existing) throw new Error(`Tianmo schedule ${scheduleId} not found.`);
    this.schedules.set(scheduleId, { ...existing, nextRunAt, lastRunAt });
  }

  async enqueueRun(
    scheduleId: string, scheduledAt: string, initialCheckpoint: Readonly<Record<string, unknown>> = {},
  ): Promise<TianmoRun> {
    if (!this.schedules.has(scheduleId)) throw new Error(`Tianmo schedule ${scheduleId} not found.`);
    // 入队幂等：同一个 (计划, 时刻) 只有一次
    const existing = [...this.runs.values()]
      .find((r) => r.scheduleId === scheduleId && r.scheduledAt === scheduledAt);
    if (existing) return existing;
    this.seq += 1;
    const run: TianmoRun = {
      id: `run-${this.seq}`, scheduleId, scheduledAt,
      status: "queued", attempt: 0, checkpoint: initialCheckpoint,
    };
    this.runs.set(run.id, run);
    return run;
  }

  async readRun(runId: string): Promise<TianmoRun | undefined> {
    return this.runs.get(runId);
  }

  async hasActiveRun(scheduleId: string, at: Date): Promise<boolean> {
    return [...this.runs.values()].some((r) =>
      r.scheduleId === scheduleId && r.status === "running" && (r.leaseExpiresAt ?? 0) > at.getTime());
  }

  async listRetryableRuns(at: Date): Promise<ReadonlyArray<TianmoRun>> {
    return [...this.runs.values()]
      .filter((r) => {
        const max = this.schedules.get(r.scheduleId)?.maxAttempts ?? 3;
        if (r.attempt >= max) return false;
        if (r.status === "queued") return true;
        if (r.status === "failed") return !!r.retryAt && Date.parse(r.retryAt) <= at.getTime();
        return r.status === "running" && (r.leaseExpiresAt ?? 0) <= at.getTime();
      })
      .sort((a, b) =>
        Date.parse(a.retryAt ?? a.scheduledAt) - Date.parse(b.retryAt ?? b.scheduledAt)
        || a.id.localeCompare(b.id));
  }

  async listSuccessfulRuns(scheduleId: string, limit: number): Promise<ReadonlyArray<TianmoRun>> {
    return [...this.runs.values()]
      .filter((r) => r.scheduleId === scheduleId && r.status === "succeeded")
      .sort((a, b) => Date.parse(b.scheduledAt) - Date.parse(a.scheduledAt))
      .slice(0, limit);
  }

  async listLatestSuccessfulRuns(limit: number): Promise<ReadonlyArray<TianmoRun>> {
    return [...this.runs.values()]
      .filter((r) => r.status === "succeeded")
      .sort((a, b) => Date.parse(b.scheduledAt) - Date.parse(a.scheduledAt))
      .slice(0, limit);
  }

  async claimRun(runId: string, ownerId: string, leaseMs: number): Promise<boolean> {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Tianmo run ${runId} not found.`);
    const nowMs = this.now().getTime();
    const max = this.schedules.get(run.scheduleId)?.maxAttempts ?? 3;
    if (run.status === "succeeded" || run.status === "cancelled") return false;
    if (run.status === "failed"
      && (run.attempt >= max || !run.retryAt || Date.parse(run.retryAt) > nowMs)) return false;
    if (run.status === "running"
      && ((run.leaseExpiresAt ?? 0) > nowMs || run.attempt >= max)) return false;
    this.runs.set(runId, {
      ...run, status: "running", attempt: run.attempt + 1,
      leaseOwner: ownerId, leaseExpiresAt: nowMs + leaseMs,
      startedAt: run.startedAt ?? this.now().toISOString(),
      retryAt: undefined,
    });
    return true;
  }

  /* 下面两个不在端口里，是 worker（studio 侧）要用的。 */
  async ownsActiveLease(runId: string, ownerId: string): Promise<boolean> {
    const run = this.runs.get(runId);
    return !!run && run.status === "running" && run.leaseOwner === ownerId
      && (run.leaseExpiresAt ?? 0) > this.now().getTime();
  }

  async renewLease(runId: string, ownerId: string, leaseMs: number): Promise<boolean> {
    if (!(await this.ownsActiveLease(runId, ownerId))) return false;
    const run = this.runs.get(runId)!;
    this.runs.set(runId, { ...run, leaseExpiresAt: this.now().getTime() + leaseMs });
    return true;
  }

  /** 持租约才让写 —— 租约过期后本人也不行，那时候别人可能已经接手了。 */
  private held(runId: string, ownerId: string): TianmoRun {
    const run = this.runs.get(runId);
    const nowMs = this.now().getTime();
    if (!run || run.status !== "running" || run.leaseOwner !== ownerId
      || (run.leaseExpiresAt ?? 0) <= nowMs) {
      throw new Error(`Tianmo run ${runId} does not hold an active lease for ${ownerId}.`);
    }
    return run;
  }

  async updateCheckpoint(
    runId: string, ownerId: string, checkpoint: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    this.runs.set(runId, { ...this.held(runId, ownerId), checkpoint });
  }

  async completeRun(
    runId: string, ownerId: string,
    status: Exclude<TianmoRunStatus, "queued" | "running">,
    checkpoint: Readonly<Record<string, unknown>>, error?: string,
  ): Promise<void> {
    const run = this.held(runId, ownerId);
    this.runs.set(runId, {
      ...run, status, checkpoint, error,
      completedAt: this.now().toISOString(),
      leaseOwner: undefined, leaseExpiresAt: undefined,
    });
  }

  /** 失败 + 指数退避（端口里没有，调度用例要用它造重试场景）。 */
  async failRun(
    runId: string, ownerId: string, checkpoint: Readonly<Record<string, unknown>>, error: string,
  ): Promise<void> {
    const run = this.held(runId, ownerId);
    const backoff = this.schedules.get(run.scheduleId)?.retryBackoffMs ?? 60_000;
    this.runs.set(runId, {
      ...run, status: "failed", checkpoint, error,
      completedAt: this.now().toISOString(),
      retryAt: new Date(this.now().getTime() + backoff * 2 ** Math.max(0, run.attempt - 1)).toISOString(),
      leaseOwner: undefined, leaseExpiresAt: undefined,
    });
  }
}
