/**
 * 采集队列的存储端口。
 *
 * 原来这里是一个自带 SQLite 的 `TianmoScheduleStore` 类；队列迁到 Postgres 之后
 * （`@skoob/core/db` 的 tianmo-schedule-store），引擎这边**只留接口** ——
 * 引擎不该知道数据落在哪，这样调度算法用一个假实现就能测，不用起数据库。
 *
 * 全部异步：Postgres 没有同步接口，装成同步只会把 await 藏进调用方看不见的地方。
 */
import type {
  TianmoRun, TianmoRunStatus, TianmoSchedule,
} from "./model.js";

export interface TianmoScheduleStorePort {
  /* 计划 */
  listDueSchedules(at: Date): Promise<ReadonlyArray<TianmoSchedule>>;
  readSchedule(scheduleId: string): Promise<TianmoSchedule | undefined>;
  advanceSchedule(scheduleId: string, nextRunAt: string, lastRunAt: string): Promise<void>;

  /* 运行 */
  enqueueRun(scheduleId: string, scheduledAt: string, initialCheckpoint?: Readonly<Record<string, unknown>>): Promise<TianmoRun>;
  readRun(runId: string): Promise<TianmoRun | undefined>;
  hasActiveRun(scheduleId: string, at: Date): Promise<boolean>;
  listRetryableRuns(at: Date): Promise<ReadonlyArray<TianmoRun>>;
  listSuccessfulRuns(scheduleId: string, limit: number): Promise<ReadonlyArray<TianmoRun>>;
  listLatestSuccessfulRuns(limit: number): Promise<ReadonlyArray<TianmoRun>>;

  /* 租约 */
  claimRun(runId: string, ownerId: string, leaseMs: number): Promise<boolean>;
  updateCheckpoint(runId: string, ownerId: string, checkpoint: Readonly<Record<string, unknown>>): Promise<void>;
  completeRun(
    runId: string, ownerId: string,
    status: Exclude<TianmoRunStatus, "queued" | "running">,
    checkpoint: Readonly<Record<string, unknown>>, error?: string,
  ): Promise<void>;
}
