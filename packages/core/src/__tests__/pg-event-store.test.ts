/**
 * Postgres 事件存储 —— 与 SQLite 版逐条对齐的行为规格。
 *
 * 工作流的全部事实都在这里：拆到第几批、哪步失败、恢复过几次。迁移时语义
 * 差一点，代价就是拆到一半的书接不上、或者两个进程同时推进把事件插乱。
 *
 * 需要真实的 Postgres（SKOOB_DATABASE_URL）；没配就跳过 —— 事件存储的正确性
 * 依赖真实事务与并发语义，用假 pool 测等于什么都没测。
 */
import { describe, it, expect, afterEach, beforeEach, afterAll } from "vitest";
import { PgWorkflowEventStore } from "../workflow/pg-event-store.js";
import { projectWorkflow } from "../workflow/projection.js";
import { readWorkbenchEvents } from "../db/workbench-events.js";
import { WorkflowVersionConflictError } from "../workflow/event-store-shared.js";
import { createPgTestStore, hasTestDatabase, type PgTestStore } from "./helpers/pg-store.js";

const describeDb = hasTestDatabase ? describe : describe.skip;

/**
 * 每个用例一个独立 schema。
 *
 * 不隔离的话，`releaseOwnerLeases` 这类**按 owner 扫全表**的操作会跨用例互删，
 * 断言时对时错；而且用例会把 `test-wf-…` 写进真实的工作流表，worker 起来后
 * 会真的去推进它们。
 */
let pg: PgTestStore;
let pool: PgTestStore["schema"]["pool"];
let store: PgWorkflowEventStore;
let wf: string;
let counter = 0;

beforeEach(async () => {
  if (!hasTestDatabase) return;
  counter += 1;
  pg = await createPgTestStore("pg-event-store");
  pool = pg.schema.pool;
  store = pg.store;
  wf = `test-wf-${counter}`;
});

afterAll(async () => { if (pg) await pg.cleanup(); });

const created = { type: "workflow.created" as const, data: { plan: { steps: [] } } };
const started = { type: "workflow.started" as const, data: {} };

describeDb("append / read", () => {
  it("commits a current snapshot and replayable book event with workflow progress", async () => {
    const plan = { id: wf, mode: "write", steps: [{ id: "intent", type: "intent", version: 1, input: { bookId: "snapshot-book" }, dependsOn: [], requiresReview: true }] };
    await store.append(wf, 0, [{ type: "workflow.created", data: { plan } }]);
    expect(await store.snapshot(wf)).toEqual(projectWorkflow(await store.read(wf)));
    await store.append(wf, 1, [started]);
    const current = await store.snapshot(wf);
    expect(current?.status).toBe("running");
    expect(current?.version).toBe(2);
    expect((await readWorkbenchEvents(pool, "snapshot-book", 0)).at(-1)?.data).toMatchObject({version:current?.version,status:current?.status});
    await store.append(wf, 2, [{ type: "workflow.cancelled", data: {} }]);
    expect(await store.listRunnableWorkflowIds()).not.toContain(wf);
  });

  it("首次追加从 version 0 开始，序号从 1 递增", async () => {
    const events = await store.append(wf, 0, [created, started]);
    expect(events.map((e) => e.sequence)).toEqual([1, 2]);
    expect(await store.version(wf)).toBe(2);
  });

  it("读回来的事件顺序与内容一致", async () => {
    await store.append(wf, 0, [created, started]);
    const read = await store.read(wf);
    expect(read.map((e) => e.type)).toEqual(["workflow.created", "workflow.started"]);
    expect(read[0]!.data).toEqual({ plan: { steps: [] } });
  });

  it("afterSequence 只返回之后的事件（增量读）", async () => {
    await store.append(wf, 0, [created, started]);
    const read = await store.read(wf, 1);
    expect(read.map((e) => e.sequence)).toEqual([2]);
  });

  it("版本对不上 → 抛冲突，且一条都不写入", async () => {
    await store.append(wf, 0, [created]);
    await expect(store.append(wf, 0, [started]))
      .rejects.toBeInstanceOf(WorkflowVersionConflictError);
    expect(await store.version(wf)).toBe(1);
    expect(await store.read(wf)).toHaveLength(1);
  });

  it("空输入 → 空结果，不动版本", async () => {
    await store.append(wf, 0, [created]);
    expect(await store.append(wf, 1, [])).toEqual([]);
    expect(await store.version(wf)).toBe(1);
  });

  it("不认识的事件类型 → 拒收，整批回滚", async () => {
    await expect(store.append(wf, 0, [
      created,
      { type: "step.unknown-type" as never, data: {} },
    ])).rejects.toThrow(/Unsupported workflow event type/);
    expect(await store.read(wf)).toHaveLength(0);
  });

  it("不存在的工作流 → version 0、事件为空", async () => {
    expect(await store.version(wf)).toBe(0);
    expect(await store.read(wf)).toEqual([]);
  });

  it("listWorkflowIds 列出所有流", async () => {
    await store.append(wf, 0, [created]);
    expect(await store.listWorkflowIds()).toContain(wf);
  });
});

describeDb("data_json 字节保真（指纹依赖它）", () => {
  it("键顺序原样保留 —— 存 jsonb 会重排，导致步骤指纹全变、缓存全失效", async () => {
    const data = { zeta: 1, alpha: 2, middle: { second: "b", first: "a" } };
    await store.append(wf, 0, [{ type: "workflow.created", data }]);
    const read = await store.read(wf);
    expect(JSON.stringify(read[0]!.data)).toBe(JSON.stringify(data));
  });

  it("中文与特殊字符原样返回", async () => {
    const data = { title: "苟在初圣魔门当人材", note: 'quote:" back\\slash 换行\n' };
    await store.append(wf, 0, [{ type: "workflow.created", data }]);
    expect((await store.read(wf))[0]!.data).toEqual(data);
  });

  it("大数值不被规范化", async () => {
    const data = { offset: 1787983992657, ratio: 1.2000 };
    await store.append(wf, 0, [{ type: "workflow.created", data }]);
    expect((await store.read(wf))[0]!.data).toEqual({ offset: 1787983992657, ratio: 1.2 });
  });
});

describeDb("lease", () => {
  it("selects script tasks before the due-work limit without changing the existing unfiltered queue",async () => {
    const plan=(id: string,mode: string) => ({ id,mode,steps: [{ id: "step",type: "fixture",version: 1,input: {},requiresReview: false }] });
    const script=`${wf}-script`,novel=`${wf}-novel`;
    await store.append(script,0,[{ type: "workflow.created",data: { plan: plan(script,"script") } }]);
    await store.append(novel,0,[{ type: "workflow.created",data: { plan: plan(novel,"write") } }]);
    expect(await store.listRunnableWorkflowIds("script")).toEqual([script]);
    expect(await store.listRunnableWorkflowIds()).toEqual(expect.arrayContaining([script,novel]));
    await store.claim(script,"script-runner",60_000);expect(await store.listRunnableWorkflowIds("script")).toEqual([]);
  });
  it("excludes a live lease from runnable work and restores expired or released work", async () => {
    await store.append(wf, 1, [started]);
    expect(await store.listRunnableWorkflowIds()).toContain(wf);
    await store.claim(wf, "web-runner", 60_000);
    expect(await store.listRunnableWorkflowIds()).not.toContain(wf);
    await store.releaseLease(wf, "web-runner");
    expect(await store.listRunnableWorkflowIds()).toContain(wf);
    const past = new PgWorkflowEventStore({ pool, now: () => new Date(Date.now() - 120_000) });
    await past.claim(wf, "dead-runner", 1_000);
    expect(await store.listRunnableWorkflowIds()).toContain(wf);
  });

  beforeEach(async () => { if (hasTestDatabase) await store.append(wf, 0, [created]); });

  it("首次抢占成功", async () => {
    expect(await store.claim(wf, "owner-a", 60_000)).toBe(true);
    expect(await store.holdsLease(wf, "owner-a")).toBe(true);
  });

  it("别人持有且未过期 → 抢不到", async () => {
    await store.claim(wf, "owner-a", 60_000);
    expect(await store.claim(wf, "owner-b", 60_000)).toBe(false);
    expect(await store.holdsLease(wf, "owner-b")).toBe(false);
  });

  it("自己再抢是续期，不是失败", async () => {
    await store.claim(wf, "owner-a", 60_000);
    expect(await store.claim(wf, "owner-a", 60_000)).toBe(true);
  });

  it("过期后别人抢得到 —— 进程被 kill 时靠这个回收", async () => {
    const past = new PgWorkflowEventStore({ pool, now: () => new Date(Date.now() - 120_000) });
    await past.claim(wf, "owner-dead", 1_000);
    expect(await store.claim(wf, "owner-b", 60_000)).toBe(true);
  });

  it("续期只对持有者有效", async () => {
    await store.claim(wf, "owner-a", 60_000);
    expect(await store.renewLease(wf, "owner-a", 60_000)).toBe(true);
    expect(await store.renewLease(wf, "owner-b", 60_000)).toBe(false);
  });

  it("已过期的 lease 不能续期（要重新抢）", async () => {
    const past = new PgWorkflowEventStore({ pool, now: () => new Date(Date.now() - 120_000) });
    await past.claim(wf, "owner-a", 1_000);
    expect(await store.renewLease(wf, "owner-a", 60_000)).toBe(false);
  });

  it("holdsLease 对过期的返回 false —— bigint 要按数字比，不是字符串", async () => {
    const past = new PgWorkflowEventStore({ pool, now: () => new Date(Date.now() - 120_000) });
    await past.claim(wf, "owner-a", 1_000);
    expect(await store.holdsLease(wf, "owner-a")).toBe(false);
  });

  it("释放只对持有者有效", async () => {
    await store.claim(wf, "owner-a", 60_000);
    expect(await store.releaseLease(wf, "owner-b")).toBe(false);
    expect(await store.releaseLease(wf, "owner-a")).toBe(true);
    expect(await store.holdsLease(wf, "owner-a")).toBe(false);
  });

  it("releaseOwnerLeases 释放该 owner 的全部 —— 优雅退出靠它", async () => {
    const other = `${wf}-b`;
    await store.append(other, 0, [created]);
    await store.claim(wf, "owner-a", 60_000);
    await store.claim(other, "owner-a", 60_000);
    expect(await store.releaseOwnerLeases("owner-a")).toBe(2);
    expect(await store.holdsLease(wf, "owner-a")).toBe(false);
  });

  it("releaseOwnerLeases 不碰别人的 lease", async () => {
    const other = `${wf}-b`;
    await store.append(other, 0, [created]);
    await store.claim(wf, "owner-a", 60_000);
    await store.claim(other, "owner-b", 60_000);
    expect(await store.releaseOwnerLeases("owner-a")).toBe(1);
    expect(await store.holdsLease(other, "owner-b")).toBe(true);
  });

  it("对不存在的工作流抢占 → 抛错（不能给幽灵工作流发推进权）", async () => {
    await expect(store.claim(`${wf}-ghost`, "owner-a", 60_000))
      .rejects.toThrow(/not found/);
  });
});

describeDb("并发", () => {
  it("同时追加只有一个成功 —— 这是不搞乱事件顺序的根本保障", async () => {
    await store.append(wf, 0, [created]);
    const results = await Promise.allSettled([
      store.append(wf, 1, [started]),
      store.append(wf, 1, [started]),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    expect(ok).toHaveLength(1);
    expect(await store.version(wf)).toBe(2);
  });

  it("同时抢 lease 只有一个拿到", async () => {
    await store.append(wf, 0, [created]);
    const [a, b] = await Promise.all([
      store.claim(wf, "owner-a", 60_000),
      store.claim(wf, "owner-b", 60_000),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });
});
