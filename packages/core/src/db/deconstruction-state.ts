/**
 * 拆书状态机 —— 一本书从「待拆」走到「已拆完成」的唯一事实源。
 *
 * 为什么状态必须在 Postgres、而且必须**从头就有**：
 *   模板（写书/拆书共同的产物）的户口在 PG。此前 `asset` 行是拆完之后才由
 *   registerAsset 创建的，于是整个拆书过程中 PG 里没有任何一行代表
 *   「这本书正在被拆成模板」；前端只能看到一个粗粒度的 in_progress，
 *   拆到哪一步、卡在哪里全是黑盒。一本 1440 章的书拆了几小时，
 *   用户看到的只是一个转圈。
 *
 * 而且此前的状态登记是允许失败的：
 *   ```ts
 *   }).catch(() => false);
 *   console.log(ok ? `书目登记：拆书中` : `书目登记失败（拆书继续，可稍后补登记）`);
 *   ```
 *   「拆书继续」——PG 写不进去照样烧几个小时的模型开销。本模块一律走
 *   {@link queryStrict}：状态写不进去就停，不允许出现不可见的拆书。
 *
 * 两种开拆入口，见 {@link beginDeconstruction}。
 */
import { currentCostContext } from "../llm/cost-context.js";
import type { DeconstructionExecution } from "../tianwang/masters.js";
import { queryStrict, getPool, requirePool } from "./pool.js";
import type { PoolClient } from "pg";
import {
  DECONSTRUCTION_MASTERS,
  DECONSTRUCTION_GATES,
  masterForStage,
  type DeconstructionStage,
  type AuditReport,
} from "../tianwang/masters.js";
import { normalizeWorkflowUsage } from "../workflow/usage.js";
import type { WorkflowUsage } from "../workflow/contracts.js";
import { appendWorkbenchEvent } from "./workbench-events.js";
import { isDeconstructionExecuting } from "./deconstruction-execution.js";

/**
 * 拆书活动事件：状态机每次落库后向 workbench_events 追加一条广播，
 * 经 LISTEN/NOTIFY + SSE 推到前端——页面上滚动的执行行就是它。
 *
 * 事件写入允许失败（catch 吞掉）：它只是「让你看见」，绝不能反过来
 * 阻塞状态机本身。节流只针对同书同文案的高频进度行（章纲逐批上报），
 * 终态和换关永远直发。
 */
const activityThrottle = new Map<string, number>();
const ACTIVITY_THROTTLE_MS = 700;
export function emitDeconstructionActivity(slug: string, label: string, detail?: string, force = false,
  context?: { readonly stage?: string; readonly kind?: string; readonly chapterNumbers?: readonly number[]; readonly execution?: DeconstructionExecution }): void {
  const execution = context?.execution ?? currentCostContext()?.execution;
  const chapterNumbers = context?.chapterNumbers ? [...context.chapterNumbers] : undefined;
  const key = `${slug}\n${execution?.id ?? ""}\n${context?.stage ?? ""}\n${context?.kind ?? ""}\n${JSON.stringify(chapterNumbers ?? [])}\n${label}\n${detail ?? ""}`;
  const now = Date.now();
  const last = activityThrottle.get(key) ?? 0;
  if (!force && now - last < ACTIVITY_THROTTLE_MS) return;
  activityThrottle.set(key, now);
  if (activityThrottle.size > 500) {
    for (const [k, at] of activityThrottle) if (now - at > 60_000) activityThrottle.delete(k);
  }
  void (async () => {
    let client: PoolClient | undefined;
    try {
      client = await requirePool().connect();
      await appendWorkbenchEvent(client, slug, "deconstruction:activity", { slug, label, ...(execution ? { execution } : {}), ...(detail ? { detail } : {}),
      ...(context?.stage ? { stage: context.stage } : {}), ...(context?.kind ? { kind: context.kind } : {}),
      ...(chapterNumbers ? { chapterNumbers } : {}), at: new Date(now).toISOString() }); }
    catch { /* 可见性事件失败不阻塞状态机 */ }
    finally { client?.release(); }
  })();
}

/**
 * 拆书读取原文的字数进度（统一执行日志用）。事件数据固定滚动更新一行，
 * 节流按时间不按文案；调用方（补拆观察器）另有 2 秒级节流，这里 900ms 兜底。
 */
export function emitDeconstructionLlmProgress(slug: string, progress: { readonly status: string; readonly totalChars: number; readonly elapsedMs: number }): void {
  const now = Date.now();
  const execution = currentCostContext()?.execution;
  const key = `llm:${slug}:${execution?.id ?? ""}`;
  const last = activityThrottle.get(key) ?? 0;
  if (now - last < 900) return;
  activityThrottle.set(key, now);
  void (async () => {
    let client: PoolClient | undefined;
    try { client = await requirePool().connect(); await appendWorkbenchEvent(client, slug, "deconstruction:llm", { slug, ...(execution ? { execution } : {}), status: progress.status, totalChars: Math.max(0, Math.floor(progress.totalChars)), elapsedMs: Math.max(0, Math.floor(progress.elapsedMs)), at: new Date().toISOString() }); }
    catch { /* 可见性事件失败不阻塞状态机 */ }
    finally { client?.release(); }
  })();
}

/** Catalog-only receipt, for callers that already loaded the source separately. */
export function deconstructionCatalogCompletedSql(alias = "book_catalog"): string {
  return `COALESCE((${alias}.deconstructed_at IS NOT NULL
    AND ${alias}.book_chapters > 0 AND ${alias}.scope_chapters = ${alias}.book_chapters
    AND ${alias}.audit_report->>'passed' = 'true'
    AND (NOT (${alias}.audit_report ? 'completion') OR (
      ${alias}.audit_report->'completion'->>'assetsProcessed' = 'true'
      AND ${alias}.audit_report->'completion'->>'bookChapters' = ${alias}.book_chapters::text
      AND COALESCE((${alias}.audit_report->'completion'->>'skippedChapters')::numeric, 0)
          + (${alias}.audit_report->'completion'->>'analyzedChapters')::numeric = ${alias}.book_chapters::numeric))), FALSE)`;
}

/** Whole-book completion receipt. A timestamp or an asset version alone is never sufficient. */
export function deconstructionCompletedSql(alias = "book_catalog"): string {
  return `(${deconstructionCatalogCompletedSql(alias)}
    AND NOT EXISTS(SELECT 1 FROM tianwang_source source
      WHERE source.source_id=${alias}.slug AND source.chapter_count <> ${alias}.book_chapters))`;
}

export function isDeconstructionStateEnabled(): boolean {
  return getPool() !== null;
}

/** stage → 粗粒度状态。两者必须自洽（DB 有 CHECK 约束兜底）。 */
function coarseStatus(stage: DeconstructionStage): string {
  if (stage === "pending") return "not_started";
  if (stage === "ready") return "ready";
  if (stage === "failed") return "failed";
  return "in_progress";
}

export interface DeconstructionStateRow {
  readonly slug: string;
  readonly title: string;
  readonly stage: DeconstructionStage;
  readonly stageDone: number;
  readonly stageTotal: number;
  readonly masterId: string | null;
  readonly masterName: string | null;
  readonly failedStage: string | null;
  readonly failedReason: string | null;
  readonly agentCount: number;
  readonly assetId: string | null;
  /** 被用户叫停了。与 stage 正交：暂停不改变拆到哪一关。 */
  readonly paused: boolean;
  /** 贵价调用累计入账（009 迁移起的两列；成本可审计是硬要求）。 */
  readonly usageTokens: number;
  readonly usageCostUsd: number;
  /**
   * 全书章数与本次范围章数（011 迁移）。scope < book = 部分拆解：
   * 本次范围拆完后停在「已暂停」，不是 ready——验收与发布留到全本。
   * 范围未知的历史数据不能据此声明全本完成。
   */
  readonly bookChapters: number | null;
  readonly scopeChapters: number | null;
  /** 全书范围与验收回执均完成；独立于晚到错误，重拆必须另建任务。 */
  readonly hasCompleted?: boolean;
}

interface StateRow {
  slug: string; title: string; stage: DeconstructionStage;
  stage_done: number; stage_total: number;
  failed_stage: string | null; failed_reason: string | null;
  agent_count: number; asset_id: string | null;
  usage_tokens: string | number | null; usage_cost_usd: string | number | null;
  book_chapters: number | null; scope_chapters: number | null;
  deconstructed_at?: Date | string | null;
  full_completed?: boolean;
}

function toState(r: StateRow): DeconstructionStateRow {
  const stage = r.full_completed ? "ready" : r.stage === "ready" ? "auditing" : r.stage;
  const master = masterForStage(stage === "failed" ? r.failed_stage ?? "" : stage);
  return {
    slug: r.slug, title: r.title, stage,
    stageDone: r.stage_done ?? 0, stageTotal: r.stage_total ?? 0,
    masterId: master?.id ?? null, masterName: master?.name ?? null,
    failedStage: r.failed_stage, failedReason: r.failed_reason,
    agentCount: r.agent_count ?? 0,
    assetId: r.asset_id !== null ? String(r.asset_id) : null,
    paused: !r.full_completed && (r.stage === "ready" || (r as StateRow & { paused?: boolean }).paused === true),
    usageTokens: Number(r.usage_tokens ?? 0),
    usageCostUsd: Number(r.usage_cost_usd ?? 0),
    bookChapters: r.book_chapters ?? null,
    scopeChapters: r.scope_chapters ?? null,
    hasCompleted: r.full_completed === true,
  };
}

const SELECT_STATE = `
  SELECT slug, title, stage, stage_done, stage_total,
         (extract(epoch FROM updated_at)*1000000)::bigint AS interaction_revision,
         failed_stage, failed_reason, agent_count, asset_id,
         COALESCE((SELECT sum(c.total_tokens) FROM deconstruction_cost_call c
           JOIN deconstruction_cost_run r ON r.id=c.run_id
           WHERE r.slug=book_catalog.slug AND NOT c.voided), usage_tokens) AS usage_tokens,
         usage_cost_usd,
         book_chapters, scope_chapters, deconstructed_at,
         ${deconstructionCompletedSql()} AS full_completed,
         (paused_at IS NOT NULL) AS paused
    FROM book_catalog WHERE slug = $1`;

/**
 * 多久没动就算「卡住了」。
 *
 * 拆一本 1440 章的书，纪事师那一关每批要几十秒，脉络师归并可能十几分钟不写一次
 * 进度。半小时是留够余量的下限——真在跑的任务不会这么久毫无动静，
 * 而进程被 kill -9 的任务会永远停在那一秒。
 */
export const STALE_STAGE_MS = 30 * 60 * 1000;

/** 正在被拆的 stage —— 这些状态下不允许再开一个拆书任务。 */
const OCCUPIED: ReadonlyArray<DeconstructionStage> = [
  "stored", "indexed", "graph_ready", "chaptering",
  "outlining", "extracting", "profiling", "auditing",
];

export class DeconstructionBusyError extends Error {
  readonly slug: string;
  readonly stage: DeconstructionStage;
  constructor(slug: string, stage: DeconstructionStage) {
    const master = masterForStage(stage);
    super(`《${slug}》已在拆书中（${master?.name ?? stage}），不重复开工。`);
    this.name = "DeconstructionBusyError";
    this.slug = slug;
    this.stage = stage;
  }
}

/**
 * 开拆 —— 立模板户口。**必须在母本入对象存储之前调用。**
 *
 * 两种入口，这里统一处理：
 *
 *   1. **书目里已有这本书**（211 本预置书单之一，状态 `pending` / 待拆书）
 *      → 原地进入状态机，保留已有的分类、标签、悬赏、热度。
 *
 *   2. **书目里没有**（用户自己传了一本库里没有的书）
 *      → 直接新增一行书目，且**跳过 pending 直接进 `stored`**：
 *        它不是"等着谁来拆"，它已经在拆了。
 *
 * 两种入口都会建 `asset` 模板记录（`lifecycle='building'`）——模板的户口
 * 从第一步就存在，后面每一关的进度、失败原因才有地方挂。半成品不会出现在
 * 公共库里：对外查询一律带 `lifecycle='ready'`。
 *
 * 已在拆的直接抛 {@link DeconstructionBusyError}（去重下沉到数据库状态，
 * 不靠进程内存——内存那套一重启就失效，实测同一本书攒出 6 个工作流）。
 */
export async function beginDeconstruction(input: {
  readonly slug: string;
  readonly title: string;
  readonly author?: string;
  readonly uploadedBy?: string;
  readonly summary?: string;
  /** 已知章数时先写进 stage_total，前端立刻能显示分母。 */
  readonly chapterCount?: number;
}): Promise<DeconstructionStateRow> {
  const client = await requirePool().connect();
  // 锁住书目直到模板与书目一同提交，防止检查完成状态后又被并发完成覆盖。
  const queryStrict = async <T>(sql: string, params: ReadonlyArray<unknown>): Promise<T[]> =>
    (await client.query(sql, [...params])).rows as T[];
  try {
    await client.query("BEGIN");
    const existing = (await queryStrict<StateRow>(`${SELECT_STATE} FOR UPDATE`, [input.slug]))[0];
    if (existing && existing.full_completed) {
      throw new Error(`《${existing.title}》已经拆完，请新建拆书任务，保留原有成果。`);
    }
    if (existing && OCCUPIED.includes(existing.stage)) {
      throw new DeconstructionBusyError(input.slug, existing.stage);
    }

    // 模板记录：Stage 0 就建，building 态不对外。
    const asset = (await queryStrict<{ id: string }>(
      `INSERT INTO asset (type, slug, title, author, creator_user_id, visibility,
                          graph_id, summary, lifecycle, origin)
       VALUES ('book', $1, $2, $3, $4, 'private', $1, $5, 'building', 'deconstructed')
       ON CONFLICT (slug) WHERE type = 'book' DO UPDATE SET
         title = EXCLUDED.title,
         author = COALESCE(EXCLUDED.author, asset.author),
         lifecycle = 'building',
         origin = 'deconstructed',
         version = asset.version + 1
       RETURNING id`,
      [input.slug, input.title, input.author ?? null, input.uploadedBy ?? null, input.summary ?? ""],
    ))[0];

    // 书目：已有的原地推进，没有的新增（第二种入口直接从 stored 起步）。
    const rows = await queryStrict<StateRow>(
      `INSERT INTO book_catalog
         (slug, title, author, short_description, deconstruction_status,
          stage, stage_done, stage_total, stage_at, asset_id, graph_id,
          uploaded_by, uploaded_at, deconstructed_by, book_chapters)
       VALUES ($1,$2,$3,$4,'in_progress','stored',0,$5,now(),$6::bigint,$1,
               $7::text, CASE WHEN $7::text IS NOT NULL THEN now() ELSE NULL END, $7::text, $5)
       ON CONFLICT (slug) DO UPDATE SET
         title = EXCLUDED.title,
         author = COALESCE(book_catalog.author, EXCLUDED.author),
         deconstruction_status = 'in_progress',
         execution_host = EXCLUDED.execution_host,
         stage = 'stored',
         stage_done = 0,
         stage_total = EXCLUDED.stage_total,
         stage_at = now(),
         asset_id = EXCLUDED.asset_id,
         graph_id = COALESCE(book_catalog.graph_id, EXCLUDED.graph_id),
         uploaded_by = COALESCE(book_catalog.uploaded_by, EXCLUDED.uploaded_by),
         uploaded_at = COALESCE(book_catalog.uploaded_at, EXCLUDED.uploaded_at),
         deconstructed_by = COALESCE(EXCLUDED.deconstructed_by, book_catalog.deconstructed_by),
         -- 全书章数开工就记；范围列清空——新一轮是部分还是全本，由它自己的
         -- chapterLimit 在收尾时写，不能沿用上一轮的范围。
         book_chapters = EXCLUDED.stage_total,
         scope_chapters = NULL,
         -- 重拆先清掉上次的失败痕迹，否则列表上挂着旧错误而它正在跑。
         failed_stage = NULL,
         failed_reason = NULL,
         audit_report = NULL
       RETURNING slug, title, stage, stage_done, stage_total,
                 failed_stage, failed_reason, agent_count, asset_id`,
      [
        input.slug, input.title, input.author ?? null, input.summary ?? "",
        input.chapterCount ?? 0, asset?.id ?? null, input.uploadedBy ?? null,
      ],
    );
    if (!rows[0]) throw new Error(`拆书状态登记失败：《${input.title}》未写入书目。`);
    await client.query("COMMIT");
    return toState(rows[0]);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * 推进到下一关。
 *
 * 有批次的关（章纲、档案）用 `done`/`total` 报进度，前端显示「856/1440」
 * 而不是一个转了三小时的圈。
 */
export async function advanceStage(input: {
  readonly slug: string;
  readonly stage: Exclude<DeconstructionStage, "pending" | "ready" | "failed">;
  readonly done?: number;
  readonly total?: number;
}): Promise<void> {
  await queryStrict(
    `UPDATE book_catalog SET
       stage = $2,
       deconstruction_status = 'in_progress',
       deconstructed_at = NULL,
       stage_done = COALESCE($3::int, 0),
       stage_total = COALESCE($4::int, stage_total),
       stage_at = now(),
       failed_stage = NULL,
       failed_reason = NULL
     WHERE slug = $1 AND NOT (${deconstructionCompletedSql()})`,
    [input.slug, input.stage, input.done ?? null, input.total ?? null],
  );
  emitDeconstructionActivity(input.slug, `进入「${masterForStage(input.stage)?.name ?? input.stage}」关`,
    input.total ? `${input.done ?? 0}/${input.total}` : undefined, true, { stage: input.stage, kind: "stage.started" });
}

/** 只更新阶段内进度（拆章纲跑批时高频调用，不改 stage）。 */
export async function reportStageProgress(
  slug: string, done: number, total: number,
): Promise<void> {
  await queryStrict(
    `UPDATE book_catalog SET stage_done = $2, stage_total = $3, stage_at = now(), deconstructed_at = NULL,
        scope_chapters = CASE WHEN stage='chaptering' THEN GREATEST(COALESCE(scope_chapters,0),$2) ELSE scope_chapters END
      WHERE slug = $1 AND stage NOT IN ('pending','failed') AND NOT (${deconstructionCompletedSql()})`,
    [slug, done, total],
  );
  emitDeconstructionActivity(slug, "进度", `${done}/${total}`, false, { kind: "stage.progress" });
}

/**
 * 贵价调用的 token/成本入账（增量累加）。
 *
 * 档案生成一次几百个实体，是拆书里最贵的一段。烧了钱必须入账——
 * 否则成本只在日志里，查账时查无此事。
 */
export async function reportUsage(slug: string, usage: WorkflowUsage): Promise<void> {
  const normalized = normalizeWorkflowUsage(usage);
  await queryStrict(
    `UPDATE book_catalog SET
       usage_tokens = usage_tokens + $2,
       usage_cost_usd = usage_cost_usd + $3,
       stage_at = now()
     WHERE slug = $1`,
    [slug, normalized.tokens, normalized.costUsd],
  );
}

/**
 * 部分范围拆完 —— 只拆了前 N 章（chapterLimit）时的终点。
 *
 * 与 completeDeconstruction 的区别：不转 ready、不验收、不发布。
 * 这本书只拆了 scopeChapters / bookChapters，状态是「已暂停」——
 * 续拆走 resume（全量索引，纪事师只补缺章），全本拆完才由验收师
 * 发布 skill 并转 ready。部分拆解的书绝不能以「已拆完成」示人：
 * 那会同时骗用户（10/1440 显示成 100%）和堵死续拆（同 id 重发撞
 * immutable Skill conflict）。
 */
export async function pausePartialDeconstruction(input: {
  readonly slug: string;
  readonly scopeChapters: number;
  readonly bookChapters: number;
  readonly agentCount: number;
}): Promise<void> {
  await queryStrict(
    `UPDATE book_catalog SET
       paused_at = now(),
       stage_done = $2,
       stage_total = $3,
       scope_chapters = $2,
       book_chapters = $3,
       agent_count = $4,
       stage_at = now()
     WHERE slug = $1 AND NOT (${deconstructionCompletedSql()})`,
    [input.slug, input.scopeChapters, input.bookChapters, input.agentCount],
  );
  emitDeconstructionActivity(input.slug, "本范围拆完，已暂停",
    `已拆 ${input.scopeChapters}/${input.bookChapters} 章，可继续拆完剩余章节`, true, { kind: "run.paused" });
}

/**
 * 判失败 —— 必须说清失败在哪一关、为什么。
 *
 * DB 有 CHECK 约束要求 `stage='failed'` 时 `failed_stage`/`failed_reason` 非空：
 * 干巴巴一个「失败」在数据库层就写不进去。
 */
export async function failDeconstruction(input: {
  readonly slug: string;
  readonly stage: DeconstructionStage;
  readonly reason: string;
  readonly report?: AuditReport;
}): Promise<void> {
  await queryStrict(
    `WITH failed AS (UPDATE book_catalog SET
       stage = 'failed',
       deconstruction_status = 'failed',
       failed_stage = $2,
       failed_reason = $3,
       audit_report = COALESCE($4::jsonb, audit_report),
       stage_at = now()
     WHERE slug = $1 AND NOT (${deconstructionCompletedSql()})
     RETURNING slug)
     UPDATE asset SET lifecycle = 'failed'
       FROM failed WHERE asset.type = 'book' AND asset.slug = failed.slug`,
    [input.slug, input.stage, input.reason, input.report ? JSON.stringify(input.report) : null],
  );
  emitDeconstructionActivity(input.slug, "拆书失败", input.reason.slice(0, 300), true, { stage: input.stage, kind: "run.failed" });
}

/**
 * 验收通过 → 转正。
 *
 * 这是唯一能把书写成 `ready` 的入口，而且**必须**带一份通过的验收报告。
 * 报告没过就抛——不允许以「大部分都好」为由放行。
 * 数据库那条 `book_catalog_ready_complete` 约束是第二道：
 * 图谱/母本/模板来源缺一，`ready` 根本插不进去。
 */
export async function completeDeconstruction(input: {
  readonly slug: string;
  readonly report: AuditReport;
  readonly agentCount: number;
  readonly graphId: string;
  readonly sourceBlobKey: string;
}): Promise<void> {
  if (!input.report.passed) {
    throw new Error(`《${input.slug}》验收未通过，拒绝标记为已拆完成。`);
  }
  const client = await requirePool().connect();
  const queryStrict = async <T>(sql: string, params: ReadonlyArray<unknown>): Promise<T[]> =>
    (await client.query(sql, [...params])).rows as T[];
  try {
    await client.query("BEGIN");
    const [existing] = await queryStrict<StateRow>(`${SELECT_STATE} FOR UPDATE`, [input.slug]);
    if (existing?.full_completed) { await client.query("COMMIT"); return; }
    const coverage = input.report.completion;
    const [source] = await queryStrict<{ chapter_count: number }>("SELECT chapter_count FROM tianwang_source WHERE source_id=$1", [input.slug]);
    if (!existing || !coverage || !coverage.assetsProcessed || coverage.bookChapters <= 0
      || coverage.analyzedChapters + (coverage.skippedChapters ?? 0) !== coverage.bookChapters
      || coverage.bookChapters !== existing.book_chapters
      || (source && source.chapter_count !== coverage.bookChapters)) {
      throw new Error("全书章节与资产处理尚未全部完成，保留当前进度，请继续未完成的步骤。");
    }
    await queryStrict(
      `WITH completed AS (UPDATE book_catalog SET
         stage = 'ready',
         deconstruction_status = 'ready',
         stage_done = stage_total,
         stage_at = now(),
         deconstructed_at = now(),
         scope_chapters = $6,
         paused_at = NULL,
         graph_id = $2,
         source_blob_key = $3,
         agent_count = $4,
         audit_report = $5::jsonb,
         failed_stage = NULL,
         failed_reason = NULL
       WHERE slug = $1 AND NOT (${deconstructionCompletedSql()})
       RETURNING slug)
       UPDATE asset SET lifecycle = 'ready', graph_id = $2, blob_key = $3, agent_count = $4
         FROM completed WHERE asset.type = 'book' AND asset.slug = completed.slug`,
      [
        input.slug, input.graphId, input.sourceBlobKey,
        input.agentCount, JSON.stringify(input.report), coverage.analyzedChapters,
      ],
    );
    await client.query("COMMIT");
    emitDeconstructionActivity(input.slug, "拆书完成", `实体 ${input.agentCount} 位 · 章 ${coverage.analyzedChapters}`, true);
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

/** 读当前状态（前端轮询/展示用）。 */
/**
 * 还没拆完、也没被暂停的那些书 —— **进程起来时要接着跑的**。
 *
 * 拆书是后台任务，进程一挂就没人推了；而库里的状态仍是 in_progress，
 * 前端于是显示「运行中」而它永远不会完成。之前红楼那本就是这样停了 2.7 天。
 * 状态是可恢复的（已完成的章不重做），所以启动时把它们捡回来。
 */
export async function listResumableDeconstructions(): Promise<ReadonlyArray<string>> {
  if (!isDeconstructionStateEnabled()) return [];
  const rows = await queryStrict<{ slug: string }>(
    `SELECT slug FROM book_catalog
     WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND deconstruction_status = 'in_progress'
       AND NOT (${deconstructionCompletedSql()})
       AND NOT EXISTS (
         SELECT 1 FROM deconstruction_record_lifecycle record
          WHERE record.slug = book_catalog.slug
            AND (record.deleted_at IS NOT NULL OR record.purge_state IS NOT NULL)
       )
       AND paused_at IS NULL
       AND COALESCE(failed_stage, '') = ''
     ORDER BY stage_at ASC NULLS LAST`,
    [],
  );
  return rows.map((r) => r.slug);
}

export async function readDeconstructionState(
  slug: string,
): Promise<DeconstructionStateRow | null> {
  const rows = await queryStrict<StateRow>(SELECT_STATE, [slug]);
  return rows[0] ? toState(rows[0]) : null;
}

/** The interaction token and business state come from the same persisted row read. */
export async function readDeconstructionInteractionState(slug: string): Promise<{ state: DeconstructionStateRow; revision: number } | null> {
  const rows = await queryStrict<StateRow & { interaction_revision: string | number }>(SELECT_STATE, [slug]);
  return rows[0] ? { state: toState(rows[0]), revision: Number(rows[0].interaction_revision) } : null;
}

/**
 * 把专家团同步进库（幂等，启动时调一次）。
 *
 * 定义源在 `tianwang/masters.ts`——那里是可执行、可单测的。这张表是它的投影，
 * 供前端展示「这一步归谁管、它的规则与边界是什么」，并让运行时把进度与失败
 * 挂到具体某位师傅身上。
 */
export async function seedDeconstructionMasters(): Promise<number> {
  if (!isDeconstructionStateEnabled()) return 0;
  for (const [position, master] of DECONSTRUCTION_MASTERS.entries()) {
    await queryStrict(
      `INSERT INTO deconstruction_master
         (slug, name, duty, stages, inputs, outputs, rules, boundaries, gates, on_fail, position)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (slug) DO UPDATE SET
         name = EXCLUDED.name, duty = EXCLUDED.duty, stages = EXCLUDED.stages,
         inputs = EXCLUDED.inputs, outputs = EXCLUDED.outputs,
         rules = EXCLUDED.rules, boundaries = EXCLUDED.boundaries,
         gates = EXCLUDED.gates, on_fail = EXCLUDED.on_fail, position = EXCLUDED.position`,
      [
        master.id, master.name, master.duty, [...master.stages],
        [...master.inputs], [...master.outputs], [...master.rules],
        [...master.boundaries], [...master.gates], master.onFail, position,
      ],
    );
  }
  for (const [position, gate] of DECONSTRUCTION_GATES.entries()) {
    await queryStrict(
      `INSERT INTO deconstruction_gate (slug, title, master_id, stage, severity, position)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (slug) DO UPDATE SET
         title = EXCLUDED.title, master_id = EXCLUDED.master_id,
         stage = EXCLUDED.stage, severity = EXCLUDED.severity, position = EXCLUDED.position`,
      [gate.id, gate.title, gate.master, gate.stage, gate.severity, position],
    );
  }
  return DECONSTRUCTION_MASTERS.length;
}

export { coarseStatus as __coarseStatusForTest };

/** 重置的判定结果，调用方要据此决定是拒绝还是放行。 */
export interface ResetOutcome {
  readonly ok: boolean;
  readonly reason: string;
  readonly previousStage: DeconstructionStage;
  /** 距上次进度推进过了多久（毫秒）；ready/pending 时为 null。 */
  readonly idleMs: number | null;
}

/**
 * 把卡死的拆书放回可重拆状态。
 *
 * 为什么必须有这个入口：拆书是小时级的长流程，进程被 kill -9 时来不及写
 * `failed_stage`，状态就永远留在中间那一关。而 `beginDeconstruction` 的防重入
 * 守卫会认为「这本书正在拆」，于是它自己出不来——既不推进，也不允许重开，
 * 只能改数据库。《红楼抄家后》就卡在 `stored` 上，而推进它的东西已经不存在了。
 *
 * 判定不能只看状态，要看**多久没动**：正在跑的任务会持续刷新 `stage_at`。
 * 光凭状态就放行，等于允许对一个真在跑的任务再开一个，两个一起写同一张图谱。
 *
 * `force` 留给「我确定它死了」的场景（比如刚重启完服务），但它是显式的，
 * 不是默认行为。
 */
export async function resetDeconstruction(input: {
  readonly slug: string;
  readonly force?: boolean;
  readonly now?: () => number;
}): Promise<ResetOutcome> {
  const rows = await queryStrict<StateRow & { stage_at: string | null }>(
    `SELECT slug, title, stage, stage_done, stage_total,
            failed_stage, failed_reason, agent_count, asset_id, stage_at, deconstructed_at,
            ${deconstructionCompletedSql()} AS full_completed
       FROM book_catalog WHERE slug = $1`,
    [input.slug],
  );
  const row = rows[0];
  if (!row) {
    return { ok: false, reason: `没有《${input.slug}》的拆书记录`, previousStage: "pending", idleMs: null };
  }

  const stage = row.stage;
  // force 仅用于卡住的未完成任务；完成资产必须保留，重拆另建任务。
  if (row.full_completed) {
    return {
      ok: false, previousStage: stage, idleMs: null,
      reason: `《${row.title}》已经拆完，请新建拆书任务，保留原有成果。`,
    };
  }
  if (stage === "pending") {
    return { ok: false, previousStage: stage, idleMs: null, reason: `《${row.title}》还没开始拆，不需要重置` };
  }

  // failed 本来就允许重开，重置只是顺手清掉失败痕迹。
  const now = input.now?.() ?? Date.now();
  const stageAt = row.stage_at ? new Date(row.stage_at).getTime() : null;
  const idleMs = stageAt === null ? null : now - stageAt;

  if (stage !== "failed" && !input.force) {
    if (idleMs !== null && idleMs < STALE_STAGE_MS) {
      const minutes = Math.round(idleMs / 60_000);
      return {
        ok: false, previousStage: stage, idleMs,
        reason:
          `《${row.title}》${minutes} 分钟前还在推进（${stage}），看起来仍在拆解中。`
          + `确定它已经死了的话，用 force 重置。`,
      };
    }
  }

  const reset = await queryStrict(
    `UPDATE book_catalog SET
       stage = 'pending',
       deconstruction_status = 'not_started',
       stage_done = 0,
       stage_at = now(),
       failed_stage = NULL,
       failed_reason = NULL,
       -- 暂停标记必须一起清。留着的话下一次重拆会在第一个检查点就停下，
       -- 报「失败于 undefined：已暂停」——看起来像新任务挂了，
       -- 其实是上一轮的叫停还挂在那儿。
       paused_at = NULL,
       -- 范围列一起清：重拆是新的一轮，不沿用旧的「只拆了前 N 章」。
       scope_chapters = NULL
     WHERE slug = $1 AND NOT (${deconstructionCompletedSql()})
     RETURNING slug`,
    [input.slug],
  );

  if (reset.length === 0) {
    return { ok: false, previousStage: stage, idleMs, reason: "拆书状态已变化，请刷新后重试；已完成成果请新建拆书任务。" };
  }

  return {
    ok: true, previousStage: stage, idleMs,
    reason: stage === "failed"
      ? `《${row.title}》已重置，可以重新拆了`
      : `《${row.title}》卡在「${stage}」且长时间没有推进，已重置`,
  };
}

/**
 * 叫停一本正在拆的书。
 *
 * 只写一个标记，不动 stage —— 暂停与「拆到哪了」是正交的两件事。编排器在
 * 每位师傅之间、以及纪事师的每批章纲之间会检查这个标记，看到就干净地停下来。
 *
 * 所以暂停不是立刻生效的：正在跑的那一批（一批十章的模型调用）会跑完。
 * 想立刻断只能杀进程，那会丢掉这一批——不值得。
 */
export async function pauseDeconstruction(slug: string, expectedExecutionId?: string): Promise<boolean> {
  const executing = await isDeconstructionExecuting(slug);
  const rows = await queryStrict<{ stage: DeconstructionStage }>(
    `UPDATE book_catalog SET paused_at = now()
      WHERE slug = $1 AND paused_at IS NULL
        AND ((stage NOT IN ('pending','failed') AND NOT (${deconstructionCompletedSql()})) OR $2)
        AND ($3::uuid IS NULL OR EXISTS (
          SELECT 1 FROM deconstruction_cost_run r WHERE r.slug=$1 AND r.id=$3::uuid AND r.status='running'
            AND r.id=(SELECT id FROM deconstruction_cost_run WHERE slug=$1 ORDER BY started_at DESC,id DESC LIMIT 1)
          FOR SHARE))
      RETURNING stage`,
    [slug, executing, expectedExecutionId ?? null],
  );
  if (rows.length) emitDeconstructionActivity(slug, executing ? "正在暂停" : "已暂停",
    executing ? "当前批次结束后暂停，已完成进度保留" : "保留当前进度，可随时继续", true,
    { kind: executing ? "run.pause.requested" : "run.paused" });
  return rows.length > 0;
}

/**
 * 撤销暂停标记。真正的续跑由调用方重新起编排器完成。
 *
 * 续跑保留已保存的章节进度；新产出的章纲更新范围，不能在恢复时先清零。
 */
export async function clearDeconstructionPause(slug: string, options?: {
  readonly preserveCompletion?: boolean;
  readonly expectedPauseVersion?: string | null;
}): Promise<boolean> {
  const rows = await queryStrict<{ slug: string }>(
    `UPDATE book_catalog SET paused_at = NULL,
       deconstructed_at = CASE WHEN $2 THEN deconstructed_at ELSE NULL END
       WHERE slug = $1 AND ($2 OR NOT (${deconstructionCompletedSql()}))
         AND (NOT $3::boolean OR paused_at IS NOT DISTINCT FROM $4::timestamptz)
       RETURNING slug`,
    [slug, options?.preserveCompletion === true, options !== undefined && "expectedPauseVersion" in options, options?.expectedPauseVersion ?? null],
  );
  if (rows.length) emitDeconstructionActivity(slug, "已继续", "从上一进度接着拆", true);
  return rows.length > 0;
}

/** Keep PostgreSQL's full timestamp precision when a new executor adopts an old pause. */
export async function readDeconstructionPauseVersion(slug: string): Promise<string | null> {
  const [row] = await queryStrict<{ pause_version: string | null }>(
    "SELECT paused_at::text AS pause_version FROM book_catalog WHERE slug=$1", [slug]);
  return row?.pause_version ?? null;
}

/** 这本书是不是被叫停了——编排器每关之间查一次。 */
export async function isDeconstructionPaused(slug: string): Promise<boolean> {
  const rows = await queryStrict<{ paused: boolean }>(
    `SELECT (paused_at IS NOT NULL) AS paused FROM book_catalog WHERE slug = $1`,
    [slug],
  );
  return rows[0]?.paused === true;
}
