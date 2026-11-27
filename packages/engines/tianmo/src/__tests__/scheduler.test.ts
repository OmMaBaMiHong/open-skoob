/**
 * 调度算法的用例 —— 补跑策略、并发策略、新鲜度截止、时区 cron。
 *
 * 队列迁 Postgres 之后这里换成内存假实现（见 helpers/fake-schedule-store.ts）：
 * 这些断言测的是**引擎怎么决定该跑哪一次**，跟数据落在哪无关，不该为它们起库。
 * 存储那一半的语义（跨进程抢占、事件流游标、退避落库）由
 * `packages/core/src/__tests__/tianmo-schedule-store.test.ts` 钉死。
 */
import { describe, expect, it } from "vitest";
import { TianmoScheduler } from "../scheduler.js";
import { FakeScheduleStore } from "./helpers/fake-schedule-store.js";
import type { TianmoSchedule } from "../model.js";

const schedule = {
  id: "daily-trends",
  enabled: true,
  timezone: "Asia/Shanghai",
  cron: "0 9 * * *",
  sourceIds: ["fanqie", "rsshub"],
  maxItemsPerRun: 10,
  maxSeedsPerRun: 3,
  nextRunAt: "2026-07-25T01:00:00.000Z",
} as const satisfies TianmoSchedule;

function setup(now: Date, over: Partial<TianmoSchedule> = {}) {
  let clock = now;
  const store = new FakeScheduleStore(() => clock);
  store.upsertSchedule({ ...schedule, ...over });
  return {
    store,
    scheduler: new TianmoScheduler({ now: () => clock }),
    tick: (at: string) => { clock = new Date(at); },
  };
}

describe("Tianmo scheduler · 时间", () => {
  it("按时区算下一次，跨夏令时也对", () => {
    const scheduler = new TianmoScheduler({ now: () => new Date("2026-07-25T00:30:00.000Z") });
    expect(scheduler.nextRunAt("0 9 * * *", "Asia/Shanghai")).toBe("2026-07-25T01:00:00.000Z");
    const springForward = new TianmoScheduler({ now: () => new Date("2026-03-08T06:00:00.000Z") });
    expect(springForward.nextRunAt("30 2 * * *", "America/New_York")).toBe("2026-03-08T07:30:00.000Z");
  });
});

describe("Tianmo scheduler · 补跑策略", () => {
  it("latest：只跑最近那一次，不把错过的每一次都补一遍", async () => {
    const { store, scheduler } = setup(new Date("2026-07-25T02:00:00.000Z"), {
      nextRunAt: "2026-07-23T01:00:00.000Z", catchUpPolicy: "latest",
    });
    const claimed = await scheduler.enqueueDueRuns(store, "worker", 60_000);
    expect(claimed).toHaveLength(1);
    expect((await store.readRun(claimed[0]!.runId))?.scheduledAt).toBe("2026-07-25T01:00:00.000Z");
    expect((await store.readSchedule(schedule.id))?.nextRunAt).toBe("2026-07-26T01:00:00.000Z");
  });

  it("all + 不许并发：一次只推进一场，上一场收尾后才轮到下一场", async () => {
    const { store, scheduler } = setup(new Date("2026-07-25T02:00:00.000Z"), {
      nextRunAt: "2026-07-23T01:00:00.000Z", catchUpPolicy: "all",
      overlapPolicy: "skip", freshnessDeadlineMs: 604_800_000,
    });
    const first = await scheduler.enqueueDueRuns(store, "worker", 60_000);
    expect(first).toHaveLength(1);
    expect((await store.readRun(first[0]!.runId))?.scheduledAt).toBe("2026-07-23T01:00:00.000Z");
    expect((await store.readSchedule(schedule.id))?.nextRunAt).toBe("2026-07-24T01:00:00.000Z");

    await store.completeRun(first[0]!.runId, "worker", "succeeded", {});
    const second = await scheduler.enqueueDueRuns(store, "worker", 60_000);
    expect(second).toHaveLength(1);
    expect((await store.readRun(second[0]!.runId))?.scheduledAt).toBe("2026-07-24T01:00:00.000Z");
  });

  it("all + 允许并发：过期的那几场记成 cancelled，没过期的照跑", async () => {
    const { store, scheduler } = setup(new Date("2026-07-25T02:00:00.000Z"), {
      nextRunAt: "2026-07-23T01:00:00.000Z", catchUpPolicy: "all",
      overlapPolicy: "allow", freshnessDeadlineMs: 90_000_000,
    });
    const claimed = await scheduler.enqueueDueRuns(store, "worker", 60_000);
    const times = await Promise.all(claimed.map(async ({ runId }) => (await store.readRun(runId))?.scheduledAt));
    expect(times).toEqual(["2026-07-24T01:00:00.000Z", "2026-07-25T01:00:00.000Z"]);
    // 太老的那一场不是被忽略，是**留了痕**：作者要能看到「这次没跑，因为太旧了」
    expect(await store.enqueueRun(schedule.id, "2026-07-23T01:00:00.000Z"))
      .toMatchObject({ status: "cancelled", error: expect.stringContaining("freshness") });
  });
});

describe("Tianmo scheduler · 并发", () => {
  it("上一场还持着租约时不推进计划", async () => {
    const now = new Date("2026-07-25T01:00:00.000Z");
    const { store, scheduler } = setup(now);
    const existing = await store.enqueueRun(schedule.id, schedule.nextRunAt);
    expect(await store.claimRun(existing.id, "worker-a", 60_000)).toBe(true);
    expect(await scheduler.enqueueDueRuns(store, "worker-b", 60_000)).toEqual([]);
    expect((await store.readSchedule(schedule.id))?.nextRunAt).toBe(schedule.nextRunAt);
  });
});

describe("Tianmo scheduler · 恢复与截止", () => {
  it("进程在入队与抢占之间挂掉，重来一遍能捡回那次排队的运行", async () => {
    const { store, scheduler } = setup(new Date("2026-07-25T01:00:00.000Z"));
    const run = await store.enqueueRun(schedule.id, schedule.nextRunAt);
    const claimed = await scheduler.claimRetryableRuns(store, "worker-b", 1_000);
    expect(claimed).toEqual([{ schedule: expect.objectContaining({ id: schedule.id }), runId: run.id }]);
    expect(await store.readRun(run.id)).toMatchObject({ status: "running", attempt: 1, leaseOwner: "worker-b" });
  });

  it("排队太久越过新鲜度截止的，取消而不是拿陈数据去跑", async () => {
    const { store, scheduler, tick } = setup(new Date("2026-07-25T01:00:00.000Z"), {
      freshnessDeadlineMs: 1_800_000,
    });
    const run = await store.enqueueRun(schedule.id, schedule.nextRunAt);
    tick("2026-07-25T02:00:00.000Z");
    expect(await scheduler.claimRetryableRuns(store, "worker-b", 1_000)).toEqual([]);
    expect(await store.readRun(run.id)).toMatchObject({
      status: "cancelled", error: expect.stringContaining("freshness"),
    });
  });

  it("整段补跑都过期时，一次都不跑，但把过期那次记下来", async () => {
    const { store, scheduler } = setup(new Date("2026-07-25T02:00:00.000Z"), {
      nextRunAt: "2026-07-20T01:00:00.000Z", freshnessDeadlineMs: 1_800_000,
    });
    expect(await scheduler.enqueueDueRuns(store, "worker", 1_000)).toEqual([]);
    expect(await store.enqueueRun(schedule.id, "2026-07-25T01:00:00.000Z"))
      .toMatchObject({ status: "cancelled", error: expect.stringContaining("freshness") });
  });

  it("租约过期的运行会被别人接手", async () => {
    const { store, tick } = setup(new Date("2026-07-25T01:00:00.000Z"));
    const run = await store.enqueueRun(schedule.id, schedule.nextRunAt);
    expect(await store.claimRun(run.id, "worker-a", 1_000)).toBe(true);
    expect(await store.claimRun(run.id, "worker-b", 1_000)).toBe(false);
    tick("2026-07-25T01:00:02.000Z");
    expect(await store.listRetryableRuns(new Date("2026-07-25T01:00:02.000Z"))).toHaveLength(1);
    expect(await store.claimRun(run.id, "worker-b", 1_000)).toBe(true);
    await store.completeRun(run.id, "worker-b", "succeeded", { snapshotId: "snapshot-1" });
    expect(await store.readRun(run.id)).toMatchObject({
      status: "succeeded", checkpoint: { snapshotId: "snapshot-1" },
    });
  });

  it("同一个人也不能把还持着的租约再抢一次（否则 attempt 会白涨）", async () => {
    const { store } = setup(new Date("2026-07-25T01:00:00.000Z"));
    const run = await store.enqueueRun(schedule.id, schedule.nextRunAt);
    expect(await store.claimRun(run.id, "worker-a", 1_000)).toBe(true);
    expect(await store.claimRun(run.id, "worker-a", 1_000)).toBe(false);
    expect((await store.readRun(run.id))?.attempt).toBe(1);
  });

  it("租约过期后连本人也收不了尾", async () => {
    const { store, tick } = setup(new Date("2026-07-25T01:00:00.000Z"));
    const run = await store.enqueueRun(schedule.id, schedule.nextRunAt);
    expect(await store.claimRun(run.id, "worker-a", 1_000)).toBe(true);
    tick("2026-07-25T01:00:02.000Z");
    await expect(store.completeRun(run.id, "worker-a", "succeeded", { snapshotId: "late" }))
      .rejects.toThrow(/active lease/u);
    expect((await store.readRun(run.id))?.status).toBe("running");
  });

  it("退避到点才重试，次数用完就不再排", async () => {
    const { store, tick } = setup(new Date("2026-07-25T01:00:00.000Z"), {
      maxAttempts: 2, retryBackoffMs: 1_000,
    });
    const run = await store.enqueueRun(schedule.id, schedule.nextRunAt);
    expect(await store.claimRun(run.id, "worker-a", 1_000)).toBe(true);
    await store.failRun(run.id, "worker-a", { stage: "collected" }, "upstream failed");
    expect(await store.listRetryableRuns(new Date("2026-07-25T01:00:00.000Z"))).toEqual([]);

    tick("2026-07-25T01:00:01.000Z");
    expect(await store.listRetryableRuns(new Date("2026-07-25T01:00:01.000Z"))).toHaveLength(1);
    expect(await store.claimRun(run.id, "worker-b", 1_000)).toBe(true);
    await store.failRun(run.id, "worker-b", { stage: "collected" }, "upstream failed again");

    tick("2026-07-25T01:00:02.000Z");
    expect(await store.listRetryableRuns(new Date("2026-07-25T01:00:02.000Z"))).toEqual([]);
    expect(await store.claimRun(run.id, "worker-c", 1_000)).toBe(false);
  });

  it("作者手工触发时带进去的初始检查点要留住", async () => {
    const { store } = setup(new Date("2026-07-25T01:00:00.000Z"));
    const origin = { kind: "manual-signal", sourceRunId: "source-run", clusterId: "signal:one" };
    const run = await store.enqueueRun(schedule.id, "2026-07-25T01:00:01.000Z", { stage: "clustered", origin });
    expect((await store.readRun(run.id))?.checkpoint).toEqual({ stage: "clustered", origin });
  });

  it("同一个 (计划, 时刻) 重复入队拿回同一条", async () => {
    const { store } = setup(new Date("2026-07-25T01:00:00.000Z"));
    const first = await store.enqueueRun(schedule.id, schedule.nextRunAt);
    expect(await store.enqueueRun(schedule.id, schedule.nextRunAt)).toEqual(first);
  });
});
