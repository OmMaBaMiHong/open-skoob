/**
 * Postgres 事件存储 —— 与 SQLite 版逐条对齐的行为规格。
 *
 * 工作流的全部事实都在这里：拆到第几批、哪步失败、恢复过几次。迁移时语义
 * 差一点，代价就是拆到一半的书接不上、或者两个进程同时推进把事件插乱。
 *
 * 需要真实的 Postgres（SKOOB_DATABASE_URL）；没配就跳过 —— 事件存储的正确性
 * 依赖真实事务与并发语义，用假 pool 测等于什么都没测。
 */
import { readFile } from "node:fs/promises";
import { describe, it, expect, afterEach, beforeEach, afterAll } from "vitest";
import { PgWorkflowEventStore, workflowSnapshotView } from "../workflow/pg-event-store.js";
import { projectWorkflow, readWorkflowPlan } from "../workflow/projection.js";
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
  it.each([false, true])("indexes a queued chapter once and preserves replay and progress (adopted=%s)", async adopted => {
    const source = { id:"chapter_write-1", output:{title:"开篇", priorChapterPlan:{chapter_num:1,title:"开篇",memo:"作者章纲"}}, sourceFiles:["chapters/0001.md"] };
    const writer = { id:"chapter_write-1",type:"chapter_write",version:1,requiresReview:true,
      input:{bookId:"book",chapterNumber:1,...(adopted ? {restoredStep:source} : {})} };
    const steps = adopted ? [writer] : [{id:"chapter_plan-1",type:"chapter_plan",version:1,requiresReview:true,input:{}},writer];
    await store.append(wf,0,[{type:"workflow.created",data:{plan:{id:wf,mode:"write",steps}}}]);
    const before=await store.snapshot(wf);
    const migration = await readFile(new URL("../db/migrations/212_link_chapter_writers_to_plans.sql",import.meta.url),"utf8");
    await pool.query(migration);
    await pool.query(migration);
    const events = await store.read(wf);
    expect(events).toHaveLength(2);
    const ref = adopted ? "adopted-chapter-outlines" : "chapter_plan-1";
    expect(readWorkflowPlan(events).steps.find(s=>s.id===writer.id)?.input.chapterPlanStepId).toBe(ref);
    const snapshot=await store.snapshot(wf);
    expect(snapshot).toEqual(projectWorkflow(events));
    expect(snapshot).toMatchObject({status:before!.status,currentStepId:before!.currentStepId});
    expect(snapshot!.steps.find(s=>s.id===writer.id)).toEqual(before!.steps.find(s=>s.id===writer.id));
    await pool.query("UPDATE workflow_streams SET projection_version=0 WHERE workflow_id=$1",[wf]);
    await store.backfillProjection(wf);
    const {rows:[row]}=await pool.query("SELECT input_json::jsonb->>'chapterPlanStepId' ref FROM workflow_steps WHERE workflow_id=$1 AND step_id=$2",[wf,writer.id]);
    expect(row.ref).toBe(ref);
    if(adopted) expect((await store.confirmedWriterPlan(wf,ref))?.output.chapters).toEqual([source.output.priorChapterPlan]);
  });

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
  it("selects deconstruction tasks before the due-work limit and preserves the unfiltered queue", async () => {
    const plan = (id: string, mode: string) => ({ id, mode, steps: [{ id: "step", type: "fixture", version: 1, input: {}, requiresReview: false }] });
    const deconstruction = `${wf}-deconstruct`, novel = `${wf}-novel`;
    await store.append(deconstruction, 0, [{ type: "workflow.created", data: { plan: plan(deconstruction, "deconstruct") } }]);
    await store.append(novel, 0, [{ type: "workflow.created", data: { plan: plan(novel, "write") } }]);
    expect(await store.listRunnableWorkflowIds("deconstruct")).toEqual([deconstruction]);
    expect(await store.listRunnableWorkflowIds()).toEqual(expect.arrayContaining([deconstruction, novel]));
    await store.claim(deconstruction, "deconstruction-runner", 60_000);
    expect(await store.listRunnableWorkflowIds("deconstruct")).toEqual([]);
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

describeDb("长篇 347+ 章归一化状态与按需查询", () => {
  it("selects one unfinished step and its exact confirmed cycle, including legacy and review states", async () => {
    const input = { z: 1, a: "preserve fingerprint", chapterPlanStepId: "chapter_plan-10" };
    const planIds = ["chapter_plan-2", "chapter_plan-10", "chapter_plan-20"];
    const steps = [...planIds, "chapter_write-12", "anchor"].map(id => ({
      id, type: id.split("-")[0], version: 1, input, requiresReview: true,
    }));
    await store.append(wf, 0, [{ type: "workflow.created", data: { plan: { id: wf, mode: "write", steps } } }]);
    for (const id of planIds) {
      await store.append(wf, await store.version(wf), [
        { type: "step.output-written", data: { stepId: id, output: { title: id, volumePlan: {}, catalog: [id] },
          artifacts: [], usage: { tokens: 0, costUsd: 0 } } },
        { type: "step.confirmed", data: { stepId: id } },
      ]);
    }
    const next = await store.nextExecution(wf);
    expect(next.step).toMatchObject({ id: "chapter_write-12", attempt: 0, isLast: false });
    expect(JSON.stringify(next.step?.input)).toBe(JSON.stringify(input));
    expect((await store.confirmedWriterPlan(wf, input.chapterPlanStepId))?.output).toEqual({ title: "chapter_plan-10" });
    expect(await store.confirmedWriterPlan(wf, "missing-plan")).toBeNull();
    expect(await store.confirmedMaterialIds(wf)).toEqual(planIds);
    expect(await store.confirmedMaterialIds(wf, undefined, { "chapter_plan-2": "1:0", "chapter_plan-10": "1:5" })).toEqual(planIds.slice(1));
    const target = { view: "progress" as const, targetStepId: "chapter_plan-10" };
    const progress = await store.snapshot(wf, target);
    expect(progress?.steps.map(step => step.id)).toEqual(["chapter_plan-10"]);
    expect(progress?.steps[0]?.output?.catalog).toEqual(["chapter_plan-10"]);
    expect(progress).toEqual(workflowSnapshotView((await store.snapshot(wf))!, target));
    expect(await store.confirmedMaterial(wf, "chapter_plan-2")).toMatchObject({ output: { catalog: ["chapter_plan-2"] } });
    expect(await store.confirmedMaterial(wf, "chapter_write-12")).toBeNull();
    expect(await store.lastStepId(wf)).toBe("anchor");
    expect((await store.continuationSteps(wf, ["anchor", "chapter_write-12", "chapter_write-13"])).map(step => step.id))
      .toEqual(["chapter_write-12", "anchor"]);
    await store.append(wf, next.version, [{ type: "step.awaiting-review", data: { stepId: "chapter_write-12" } }]);
    expect(await store.nextExecution(wf)).toMatchObject({ status: "awaiting_review", step: null });
    await store.append(wf, await store.version(wf), [{ type: "step.confirmed", data: { stepId: "chapter_write-12" } }]);
    expect((await store.nextExecution(wf)).step).toMatchObject({ id: "anchor", isLast: true });
  });

  it("returns the visible volume to the workbench and keeps complete catalogs available by step", async () => {
    const first = "chapter_plan-1", current = "chapter_plan-9";
    const steps = [first, current, "chapter_plan-14"].map(id => ({ id, type: "chapter_plan", version: 1, input: {}, requiresReview: true }));
    const output = { cycle: { title: "本卷" }, volumePlan: { cycles: [{ chapter_range: "9-13" }] }, catalog: [{ volumeId: "volume-1", description: "历史目录".repeat(1000) }] };
    await store.append(wf, 0, [
      { type: "workflow.created", data: { plan: { id: wf, mode: "write", steps } } },
      { type: "step.output-written", data: { stepId: first, output, artifacts: [], usage: { tokens: 4, costUsd: 0 } } },
      { type: "step.confirmed", data: { stepId: first } },
      { type: "step.output-written", data: { stepId: current, output, artifacts: [], usage: { tokens: 8, costUsd: 0 } } },
      { type: "step.awaiting-review", data: { stepId: current } },
    ]);
    const workbench = await store.snapshot(wf, { view: "workbench" });
    expect(workflowSnapshotView((await store.snapshot(wf))!, { view: "workbench" })).toEqual(workbench);
    expect(workbench?.currentStepId).toBe(current);
    expect(workbench?.steps[0]?.output).toBeNull();
    expect(workbench?.steps[1]?.output).toEqual({ cycle: output.cycle, volumePlan: output.volumePlan });
    expect((await store.snapshot(wf, { view: "state" }))?.steps.every(step => step.output === null)).toBe(true);
    expect((await store.stepSnapshot(wf, first))?.output).toEqual(output);
    expect((await store.snapshot(wf))?.steps[1]?.output).toEqual(output);
  });

  it("reads only the action target and the current step's synchronization status for interactions", async () => {
    const previous = "chapter_write-1", current = "chapter_write-2";
    const steps = ["chapter_plan-1", previous, current].map(id => ({
      id, type: id.startsWith("chapter_plan") ? "chapter_plan" : "chapter_write", version: 1, input: {}, requiresReview: true,
    }));
    const output = { content: "正文".repeat(10_000), agentSync: { ok: false, details: "同步详情" } };
    await store.append(wf, 0, [
      { type: "workflow.created", data: { plan: { id: wf, mode: "write", steps } } },
      { type: "step.confirmed", data: { stepId: steps[0]!.id } },
      { type: "step.confirmed", data: { stepId: previous } },
      { type: "step.output-written", data: { stepId: current, output, artifacts: [], usage: { tokens: 8, costUsd: 0 } } },
      { type: "step.awaiting-review", data: { stepId: current } },
    ]);
    const interaction = await store.snapshot(wf, { view: "interaction" });
    expect(interaction).toMatchObject({ currentStepId: current, status: "awaiting_review",
      steps: [{ id: current, output: { pendingEffects: null, agentSync: { ok: false } }, artifacts: [] }],
    });
    expect(interaction?.steps[0]?.output).toEqual({ pendingEffects: null, agentSync: { ok: false } });
    const retry = await store.snapshot(wf, { view: "interaction", targetStepId: previous });
    expect(retry?.steps.map(step => [step.id, step.type])).toEqual([[previous, "chapter_write"], [current, "chapter_write"]]);
    expect(retry?.steps[0]?.output).toBeNull();
    expect((await store.stepSnapshot(wf, current))?.output).toEqual(output);
  });

  it("从旧事件按版本重建并保留原始步骤输入、重试意图和事件", async () => {
    const input = { bookId: "legacy-book", z: "first", a: { restoredStep: ["second"] } };
    const stepId = "chapter_write-1";
    const plan = { id: wf, mode: "write", steps: [{ id: stepId, type: "chapter_write", version: 1, requiresReview: true, input }] };
    await store.append(wf, 0, [
      { type: "workflow.created", data: { plan } },
      { type: "step.started", data: { stepId, attempt: 1, fingerprint: "f".repeat(64) } },
      { type: "step.failed", data: { stepId, error: "503 Service unavailable" } },
      { type: "workflow.resumed", data: { source: "user", pendingEffectsStepId: stepId } },
    ]);
    // Simulate one more append from the preceding version while rollout is in progress.
    await pool.query("INSERT INTO workflow_events(event_id,workflow_id,sequence,type,occurred_at,data_json) VALUES($1,$2,5,$3,$4,$5)",
      [`${wf}-legacy-event`, wf, "workflow.resumed", "2026-11-29T10:00:00.000Z", JSON.stringify({ source: "automatic" })]);
    await pool.query("UPDATE workflow_streams SET version=5 WHERE workflow_id=$1", [wf]);
    await pool.query("UPDATE workflow_events SET step_id=NULL WHERE workflow_id=$1", [wf]);
    const before = await store.read(wf);
    await store.migrate();
    expect(await store.snapshot(wf)).toEqual(projectWorkflow(before));
    expect(JSON.stringify((await store.stepPlan(wf, stepId))?.input)).toBe(JSON.stringify(input));
    expect(await store.read(wf)).toEqual(before);
    expect((await store.readStepEvents(wf, stepId)).map((event) => event.sequence)).toEqual([2, 3]);
    expect((await store.latestWorkflowEvent(wf, ["workflow.resumed"], "user"))?.data.pendingEffectsStepId).toBe(stepId);
    expect(await store.automaticResumeCount(wf)).toBe(1);
  });

  it("347 章确认后保持轻量，只读取本步骤并使用准确的执行状态", async () => {
    const chapterProse = "恐怖邮差在午夜推开第七扇门。".repeat(800); // ~11 KB / 章
    const steps = [
      { id: "intent", type: "intent", version: 1, input: { bookId: "book-347" }, requiresReview: false },
      { id: "outline", type: "outline", version: 1, input: { bookId: "book-347" }, requiresReview: false },
      { id: "chapter_plan-1", type: "chapter_plan", version: 1, input: { bookId: "book-347", chapterNumber: 1 }, requiresReview: false },
      ...Array.from({ length: 347 }, (_, idx) => ({
        id: `chapter_write-${idx + 1}`,
        type: "chapter_write",
        version: 1,
        input: { bookId: "book-347", chapterNumber: idx + 1 },
        requiresReview: false,
      })),
      { id: "chapter_plan-348", type: "chapter_plan", version: 1, input: { bookId: "book-347", chapterNumber: 348 }, requiresReview: true },
      { id: "anchor", type: "anchor", version: 1, input: {}, requiresReview: false },
    ];
    await store.append(wf, 0, [
      { type: "workflow.created", data: { plan: { id: wf, mode: "write", steps } } },
      { type: "workflow.started", data: {} },
      { type: "step.started", data: { stepId: "intent", attempt: 1, fingerprint: "f".repeat(64) } },
      { type: "step.output-written", data: { stepId: "intent", artifacts: [], output: { intent: { title: "恐怖邮差" } }, usage: { tokens: 10, costUsd: 0 } } },
      { type: "step.confirmed", data: { stepId: "intent" } },
      { type: "step.started", data: { stepId: "outline", attempt: 1, fingerprint: "f".repeat(64) } },
      { type: "step.output-written", data: { stepId: "outline", artifacts: [], output: { volumeMap: "全书十卷" }, usage: { tokens: 100, costUsd: 0 } } },
      { type: "step.confirmed", data: { stepId: "outline" } },
      { type: "step.started", data: { stepId: "chapter_plan-1", attempt: 1, fingerprint: "f".repeat(64) } },
      { type: "step.output-written", data: { stepId: "chapter_plan-1", artifacts: [], output: { cycle: { title: "第一卷" }, chapters: [{ chapter_num: 1, title: "雨夜来信" }] }, usage: { tokens: 100, costUsd: 0 } } },
      { type: "step.confirmed", data: { stepId: "chapter_plan-1" } },
    ]);

    let ver = await store.version(wf);
    const batchEvents = [];
    for (let ch = 1; ch <= 347; ch += 1) {
      batchEvents.push(
        { type: "step.started" as const, data: { stepId: `chapter_write-${ch}`, attempt: 1, fingerprint: "a".repeat(64) } },
        {
          type: "step.output-written" as const,
          data: {
            stepId: `chapter_write-${ch}`,
            artifacts: [],
            output: {
              content: chapterProse,
              wordCount: 11200,
              title: `第${ch}章`,
              reviewEvidence: { sourceDigest: "b".repeat(64), reviews: [{ status: "completed", observations: [{ description: "审校详情".repeat(200) }] }] },
              relations: [{ from: "邮差", to: "收件人", kind: "派送" }],
              agentSync: { ok: true },
            },
            usage: { tokens: 1000, costUsd: 0.01 },
          },
        },
        { type: "step.confirmed" as const, data: { stepId: `chapter_write-${ch}` } },
      );
    }
    batchEvents.push({
      type: "step.started" as const,
      data: { stepId: "chapter_plan-348", attempt: 2, fingerprint: "c".repeat(64) },
    });
    await store.append(wf, ver, batchEvents);

    const legacy = await pool.query(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'workflow_streams' AND column_name = 'snapshot_json'`);
    expect(legacy.rows).toHaveLength(0);

    // 活跃性检查精确命中第 348 步 attempt=2
    expect(await store.isStepActive(wf, "chapter_plan-348", 2)).toBe(true);
    expect(await store.isStepActive(wf, "chapter_plan-348", 1)).toBe(false);
    expect(await store.isStepActive(wf, "chapter_write-347", 1)).toBe(false);

    // 347 章已确认步骤不再携带重复正文/审稿证据/关系，整份 snapshot 体积远小于 250 KB（原架构 > 4.5 MB）
    const snap = await store.snapshot(wf);
    expect(snap?.status).toBe("running");
    expect(snap?.currentStepId).toBe("chapter_plan-348");
    const ch347 = snap?.steps.find((s) => s.id === "chapter_write-347");
    expect(ch347?.output).toEqual({ wordCount: 11200, title: "第347章", agentSync: { ok: true } });
    expect(Buffer.byteLength(JSON.stringify(snap), "utf8")).toBeLessThan(250_000);

    // 按需读取已确认设定与章纲（自动跳过 347 章 chapter_write）
    const confirmedFoundations = await store.confirmedStepOutputs(wf, { excludeTypes: ["chapter_write", "anchor"] });
    expect(confirmedFoundations.map((s) => s.id)).toEqual(["intent", "outline", "chapter_plan-1"]);
    const confirmedPlans = await store.confirmedStepOutputs(wf, { onlyTypes: ["chapter_plan"] });
    expect(confirmedPlans.map(step => step.id)).toEqual(["chapter_plan-1"]);

    // 按需读取单步事件只返回该步自身的事件
    const plan348Events = await store.readStepEvents(wf, "chapter_plan-348");
    expect(plan348Events).toHaveLength(1);
    expect(plan348Events[0]?.type).toBe("step.started");
  });
});
