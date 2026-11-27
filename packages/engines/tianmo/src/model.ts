export {
  RawTrendItemSchema,
  SourceHealthSchema,
  TrendSnapshotSchema,
  type RawTrendItem,
  type SourceHealth,
  type TrendSnapshot,
  type TrendFetchContext,
} from "@skoob/core";

export type TianmoCatchUpPolicy = "latest" | "all" | "none";
export type TianmoOverlapPolicy = "skip" | "allow";

export interface TianmoSchedule {
  readonly id: string;
  readonly enabled: boolean;
  readonly timezone: string;
  readonly cron: string;
  readonly sourceIds: ReadonlyArray<string>;
  readonly maxItemsPerRun: number;
  readonly maxSeedsPerRun: number;
  readonly nextRunAt: string;
  readonly lastRunAt?: string;
  readonly catchUpPolicy?: TianmoCatchUpPolicy;
  readonly overlapPolicy?: TianmoOverlapPolicy;
  readonly maxAttempts?: number;
  readonly retryBackoffMs?: number;
  readonly freshnessDeadlineMs?: number;
}

export type TianmoRunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface TianmoRun {
  readonly id: string;
  readonly scheduleId: string;
  readonly scheduledAt: string;
  readonly status: TianmoRunStatus;
  readonly attempt: number;
  readonly leaseOwner?: string;
  readonly leaseExpiresAt?: string;
  readonly checkpoint: Readonly<Record<string, unknown>>;
  readonly error?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly retryAt?: string;
}

export interface TianmoRunEvent {
  readonly sequence: number;
  readonly run: TianmoRun;
}
