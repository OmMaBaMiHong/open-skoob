import { CronExpressionParser } from "cron-parser";
import type { TianmoSchedule } from "./model.js";
import type { TianmoScheduleStorePort } from "./store-port.js";

export interface TianmoSchedulerOptions {
  readonly now?: () => Date;
}

export class TianmoScheduler {
  private readonly now: () => Date;

  constructor(options: TianmoSchedulerOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  nextRunAt(cron: string, timezone: string, from = this.now()): string {
    if (!cron.trim()) throw new Error("Tianmo cron expression is required.");
    if (!timezone.trim()) throw new Error("Tianmo schedule timezone is required.");
    const next = CronExpressionParser.parse(normalizeCron(cron), { currentDate: from, tz: timezone, strict: true }).next().toISOString();
    if (!next) throw new Error("Tianmo cron parser returned no next run.");
    return next;
  }

  async enqueueDueRuns(store: TianmoScheduleStorePort, ownerId: string, leaseMs: number): Promise<ReadonlyArray<{ schedule: TianmoSchedule; runId: string }>> {
    const now = this.now();
    const claimed: Array<{ schedule: TianmoSchedule; runId: string }> = [];
    for (const schedule of await store.listDueSchedules(now)) {
      if ((schedule.overlapPolicy ?? "skip") === "skip" && await store.hasActiveRun(schedule.id, now)) continue;
      const occurrences = dueOccurrences(schedule, now, (from) => this.nextRunAt(schedule.cron, schedule.timezone, from));
      const policy = schedule.catchUpPolicy ?? "latest";
      if (policy === "none") {
        await store.advanceSchedule(schedule.id, this.nextRunAt(schedule.cron, schedule.timezone, now), schedule.nextRunAt);
        continue;
      }
      const freshOccurrences = occurrences.filter((scheduledAt) => now.getTime() - Date.parse(scheduledAt) <= (schedule.freshnessDeadlineMs ?? 172_800_000));
      const staleOccurrences = occurrences.filter((scheduledAt) => !freshOccurrences.includes(scheduledAt));
      if (policy === "all") {
        for (const scheduledAt of staleOccurrences) {
          await cancelStaleOccurrence(store, schedule, scheduledAt, ownerId, leaseMs);
        }
      }
      if (freshOccurrences.length === 0) {
        const expiredAt = occurrences[occurrences.length - 1]!;
        if (policy !== "all") await cancelStaleOccurrence(store, schedule, expiredAt, ownerId, leaseMs);
        await store.advanceSchedule(schedule.id, this.nextRunAt(schedule.cron, schedule.timezone, now), expiredAt);
        continue;
      }
      const catchUpSelection = policy === "latest" ? freshOccurrences.slice(-1) : freshOccurrences;
      const selected = (schedule.overlapPolicy ?? "skip") === "skip" ? catchUpSelection.slice(0, 1) : catchUpSelection;
      let advanced = false;
      for (const scheduledAt of selected) {
        const run = await store.enqueueRun(schedule.id, scheduledAt);
        const didClaim = await store.claimRun(run.id, ownerId, leaseMs);
        if (didClaim) {
          claimed.push({ schedule, runId: run.id });
          advanced = true;
        } else if (run.status === "succeeded" || run.status === "failed" || run.status === "cancelled") {
          advanced = true;
        }
      }
      if (advanced) {
        const lastSelected = selected[selected.length - 1] ?? schedule.nextRunAt;
        await store.advanceSchedule(
          schedule.id,
          this.nextRunAt(schedule.cron, schedule.timezone, new Date(Date.parse(lastSelected) + 1)),
          lastSelected,
        );
      }
    }
    return claimed;
  }

  async claimRetryableRuns(store: TianmoScheduleStorePort, ownerId: string, leaseMs: number): Promise<ReadonlyArray<{ schedule: TianmoSchedule; runId: string }>> {
    const claimed: Array<{ schedule: TianmoSchedule; runId: string }> = [];
    const now = this.now();
    for (const run of await store.listRetryableRuns(now)) {
      const schedule = await store.readSchedule(run.scheduleId);
      if (!schedule) throw new Error(`Tianmo schedule ${run.scheduleId} not found for retry ${run.id}.`);
      if (now.getTime() - Date.parse(run.scheduledAt) > (schedule.freshnessDeadlineMs ?? 172_800_000)) {
        await cancelStaleRun(store, schedule, run.id, ownerId, leaseMs);
        continue;
      }
      if (await store.claimRun(run.id, ownerId, leaseMs)) claimed.push({ schedule, runId: run.id });
    }
    return claimed;
  }
}

async function cancelStaleOccurrence(
  store: TianmoScheduleStorePort,
  schedule: TianmoSchedule,
  scheduledAt: string,
  ownerId: string,
  leaseMs: number,
): Promise<void> {
  const expired = await store.enqueueRun(schedule.id, scheduledAt);
  await cancelStaleRun(store, schedule, expired.id, ownerId, leaseMs);
}

async function cancelStaleRun(
  store: TianmoScheduleStorePort,
  schedule: TianmoSchedule,
  runId: string,
  ownerId: string,
  leaseMs: number,
): Promise<void> {
  if (!(await store.claimRun(runId, ownerId, leaseMs))) return;
  await store.completeRun(runId, ownerId, "cancelled", {
    reason: "freshness-deadline",
    freshnessDeadlineMs: schedule.freshnessDeadlineMs ?? 172_800_000,
  }, "Scheduled acquisition exceeded its freshness deadline.");
}

function normalizeCron(cron: string): string {
  const fields = cron.trim().split(/\s+/u);
  if (fields.length === 5) return ["0", ...fields].join(" ");
  if (fields.length === 6) return fields.join(" ");
  throw new Error("Tianmo cron expression must contain 5 or 6 fields.");
}

function dueOccurrences(
  schedule: TianmoSchedule,
  now: Date,
  next: (from: Date) => string,
): ReadonlyArray<string> {
  const occurrences: string[] = [];
  let current = schedule.nextRunAt;
  for (let count = 0; count < 10_000 && Date.parse(current) <= now.getTime(); count += 1) {
    occurrences.push(current);
    current = next(new Date(Date.parse(current) + 1));
  }
  if (occurrences.length === 10_000) throw new Error(`Tianmo schedule ${schedule.id} exceeded catch-up limit.`);
  if (occurrences.length === 0) throw new Error(`Tianmo schedule ${schedule.id} was marked due without a due occurrence.`);
  return occurrences;
}
