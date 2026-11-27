/**
 * 天魔作业队列的五条真相：
 *   1. 同一个 (计划, 时刻) 只会入队一次 —— 补跑与并发入队都靠它幂等；
 *   2. **抢占是原子的**：两个 worker 同时抢，只有一个能拿到租约；
 *   3. 租约过期了别人才能接手，没过期谁也抢不走；
 *   4. 失败按**指数**退避排重试，`retryable:false` 则彻底不排；
 *   5. 事件流由触发器写 —— 状态变了必然留痕，不靠调用方记得补。
 *
 * 需要 SKOOB_DATABASE_URL；没配就整体跳过。
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import {
  upsertTianmoSchedule, listTianmoSchedules, listDueTianmoSchedules, advanceTianmoSchedule,
  enqueueTianmoRun, readTianmoRun, listTianmoRuns, listRetryableTianmoRuns, hasActiveTianmoRun,
  claimTianmoRun, renewTianmoLease, ownsActiveTianmoLease, updateTianmoCheckpoint,
  failTianmoRun, completeTianmoRun, listTianmoRunEvents, tianmoRunEventCursor,
  type TianmoScheduleRecord,
} from "../db/tianmo-schedule-store.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;

let pg: PgCatalogSchema;
beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("tianmo"); }, 60_000);
beforeEach(async () => { if (hasCatalogDatabase) await pg.truncateAll(); });
afterAll(async () => { if (hasCatalogDatabase) await pg.cleanup(); });

const T0 = new Date("2026-09-05T00:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

const schedule = (over: Partial<TianmoScheduleRecord> = {}): TianmoScheduleRecord => ({
  id: "daily", enabled: true, timezone: "Asia/Shanghai", cron: "0 9 * * *",
  sourceIds: ["weibo"], maxItemsPerRun: 10, maxSeedsPerRun: 3,
  nextRunAt: T0.toISOString(), catchUpPolicy: "latest", overlapPolicy: "skip",
  maxAttempts: 3, retryBackoffMs: 1000, freshnessDeadlineMs: 172_800_000,
  ...over,
});

async function queued(over: Partial<TianmoScheduleRecord> = {}) {
  await upsertTianmoSchedule(schedule(over));
  return enqueueTianmoRun("daily", T0.toISOString());
}

describeDb("计划", () => {
  it("同 id 反复写只有一行", async () => {
    await upsertTianmoSchedule(schedule());
    await upsertTianmoSchedule(schedule({ cron: "0 10 * * *" }));
    const all = await listTianmoSchedules();
    expect(all).toHaveLength(1);
    expect(all[0].cron).toBe("0 10 * * *");
  });

  it("只有启用且到点的才算 due", async () => {
    await upsertTianmoSchedule(schedule({ id: "due" }));
    await upsertTianmoSchedule(schedule({ id: "off", enabled: false }));
    await upsertTianmoSchedule(schedule({ id: "later", nextRunAt: at(60_000).toISOString() }));
    expect((await listDueTianmoSchedules(T0)).map((s) => s.id)).toEqual(["due"]);
  });

  it("推进不存在的计划要报错，不能静默无事发生", async () => {
    await expect(advanceTianmoSchedule("ghost", T0.toISOString(), T0.toISOString()))
      .rejects.toThrow(/not found/u);
  });
});

describeDb("入队", () => {
  it("同一个 (计划, 时刻) 只会有一次运行", async () => {
    const a = await queued();
    const b = await enqueueTianmoRun("daily", T0.toISOString());
    expect(b.id).toBe(a.id);
    expect(await listTianmoRuns({ limit: 10 })).toHaveLength(1);
  });

  it("计划不存在就不许入队（否则留下一条永远跑不了的孤儿运行）", async () => {
    await expect(enqueueTianmoRun("ghost", T0.toISOString())).rejects.toThrow(/not found/u);
  });
});

describeDb("租约抢占", () => {
  it("两个 worker 抢同一次，只有一个拿到", async () => {
    const run = await queued();
    const results = await Promise.all([
      claimTianmoRun(run.id, "w1", 60_000, T0),
      claimTianmoRun(run.id, "w2", 60_000, T0),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    // 只 +1 次尝试 —— 抢输的那个不该也把 attempt 加上去
    expect((await readTianmoRun(run.id))?.attempt).toBe(1);
  });

  it("租约没过期，别人抢不走；过期之后能接手", async () => {
    const run = await queued();
    expect(await claimTianmoRun(run.id, "w1", 60_000, T0)).toBe(true);
    expect(await claimTianmoRun(run.id, "w2", 60_000, at(30_000))).toBe(false);
    expect(await claimTianmoRun(run.id, "w2", 60_000, at(61_000))).toBe(true);
    expect((await readTianmoRun(run.id))?.leaseOwner).toBe("w2");
  });

  it("抢一次不存在的运行要抛，不能悄悄回 false", async () => {
    await expect(claimTianmoRun("ghost", "w1", 60_000, T0)).rejects.toThrow(/not found/u);
  });

  it("成功/取消之后不能再抢", async () => {
    const run = await queued();
    await claimTianmoRun(run.id, "w1", 60_000, T0);
    await completeTianmoRun(run.id, "w1", "succeeded", { ok: true }, at(1000));
    expect(await claimTianmoRun(run.id, "w2", 60_000, at(2000))).toBe(false);
  });

  it("次数用完就不再重试", async () => {
    const run = await queued({ maxAttempts: 1 });
    expect(await claimTianmoRun(run.id, "w1", 60_000, T0)).toBe(true);
    await failTianmoRun(run.id, "w1", {}, "炸了", at(1000));
    expect(await claimTianmoRun(run.id, "w1", 60_000, at(999_999))).toBe(false);
  });

  it("只有持租约的人能写检查点 / 收尾", async () => {
    const run = await queued();
    await claimTianmoRun(run.id, "w1", 60_000, T0);
    await expect(updateTianmoCheckpoint(run.id, "w2", { x: 1 }, at(1000))).rejects.toThrow(/active lease/u);
    await updateTianmoCheckpoint(run.id, "w1", { x: 1 }, at(1000));
    expect((await readTianmoRun(run.id))?.checkpoint).toEqual({ x: 1 });
    // 租约过期后本人也写不了 —— 这时候别人可能已经接手了
    await expect(updateTianmoCheckpoint(run.id, "w1", { x: 2 }, at(61_000))).rejects.toThrow(/active lease/u);
  });

  it("续租只对自己且租约还在的时候有效", async () => {
    const run = await queued();
    await claimTianmoRun(run.id, "w1", 60_000, T0);
    expect(await renewTianmoLease(run.id, "w2", 60_000, at(1000))).toBe(false);
    expect(await renewTianmoLease(run.id, "w1", 60_000, at(1000))).toBe(true);
    expect(await ownsActiveTianmoLease(run.id, "w1", at(60_000))).toBe(true);
    expect(await renewTianmoLease(run.id, "w1", 60_000, at(999_999))).toBe(false);
  });

  it("持租约期间算 activeRun，收尾后不算", async () => {
    const run = await queued();
    await claimTianmoRun(run.id, "w1", 60_000, T0);
    expect(await hasActiveTianmoRun("daily", at(1000))).toBe(true);
    await completeTianmoRun(run.id, "w1", "succeeded", {}, at(2000));
    expect(await hasActiveTianmoRun("daily", at(3000))).toBe(false);
  });
});

describeDb("重试", () => {
  it("失败按指数退避排重试：第 1 次等 1×backoff", async () => {
    const run = await queued({ retryBackoffMs: 1000 });
    await claimTianmoRun(run.id, "w1", 60_000, T0);
    await failTianmoRun(run.id, "w1", {}, "炸了", at(0));
    expect((await readTianmoRun(run.id))?.retryAt).toBe(at(1000).toISOString());
  });

  it("retryable:false 不排重试", async () => {
    const run = await queued();
    await claimTianmoRun(run.id, "w1", 60_000, T0);
    await failTianmoRun(run.id, "w1", {}, "源站 404", at(0), { retryable: false });
    expect((await readTianmoRun(run.id))?.retryAt).toBeUndefined();
  });

  it("租约过期被丢下的运行进得了重试队列", async () => {
    const run = await queued();
    await claimTianmoRun(run.id, "w1", 1000, T0);
    // 还没到期时不算可重试
    expect(await listRetryableTianmoRuns(at(500))).toHaveLength(0);
    expect((await listRetryableTianmoRuns(at(2000))).map((r) => r.id)).toEqual([run.id]);
  });
});

describeDb("事件流", () => {
  it("状态变了就留痕，由触发器写 —— 调用方不用记得补", async () => {
    const run = await queued();
    await claimTianmoRun(run.id, "w1", 60_000, T0);
    await completeTianmoRun(run.id, "w1", "succeeded", { done: true }, at(1000));
    const events = await listTianmoRunEvents({ after: 0, limit: 100 });
    expect(events.map((e) => e.run.status)).toEqual(["queued", "running", "succeeded"]);
    expect(await tianmoRunEventCursor()).toBe(events.at(-1)!.sequence);
  });

  it("续租不产生事件（每几秒一次，记下来纯属刷屏）", async () => {
    const run = await queued();
    await claimTianmoRun(run.id, "w1", 60_000, T0);
    const before = await tianmoRunEventCursor();
    await renewTianmoLease(run.id, "w1", 60_000, at(1000));
    expect(await tianmoRunEventCursor()).toBe(before);
  });

  it("游标能增量拉：after 之后的才回", async () => {
    const run = await queued();
    await claimTianmoRun(run.id, "w1", 60_000, T0);
    const all = await listTianmoRunEvents({ after: 0, limit: 100 });
    const rest = await listTianmoRunEvents({ after: all[0].sequence, limit: 100 });
    expect(rest.map((e) => e.sequence)).toEqual(all.slice(1).map((e) => e.sequence));
  });
});
