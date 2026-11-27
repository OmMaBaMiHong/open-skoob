/**
 * 天魔采集的计划与运行队列 —— 唯一存储。
 *
 * 替代 `.skoob/tianmo.db`（SQLite）。这是个**带租约的作业队列**：多个进程会同时
 * 来抢同一次运行，抢到的那个持有一段时间的租约，租约过期别人才能接手。
 *
 * 抢占的写法跟 SQLite 版有个实质区别 —— 那边是「BEGIN IMMEDIATE → 读一行判几个
 * 条件 → 再 UPDATE」，靠把整个库锁住来保证读到的还作数。这里把所有条件直接写进
 * 一条 UPDATE 的 WHERE 里：**判断与写入是同一个原子操作**，抢不到的自然 0 行，
 * 不需要锁全库，也没有「读完到写之间被人插队」这个窗口。
 *
 * 运行事件由数据库触发器写（见 016 迁移），不由这里补 —— 状态迁移散在
 * claim / fail / complete / checkpoint 几条路径上，指望每条都记得补一条迟早漏。
 */
import { randomUUID } from "node:crypto";
import { queryStrict } from "./pool.js";

/* ── 类型（与 @skoob/tianmo 的 model 对齐，但存储层不依赖引擎） ── */

export type TianmoRunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type TianmoCatchUpPolicy = "latest" | "all" | "none";
export type TianmoOverlapPolicy = "skip" | "allow";

export interface TianmoScheduleRecord {
  readonly id: string;
  readonly enabled: boolean;
  readonly timezone: string;
  readonly cron: string;
  readonly sourceIds: ReadonlyArray<string>;
  readonly maxItemsPerRun: number;
  readonly maxSeedsPerRun: number;
  readonly nextRunAt: string;
  readonly lastRunAt?: string;
  readonly catchUpPolicy: TianmoCatchUpPolicy;
  readonly overlapPolicy: TianmoOverlapPolicy;
  readonly maxAttempts: number;
  readonly retryBackoffMs: number;
  readonly freshnessDeadlineMs: number;
}

export interface TianmoRunRecord {
  readonly id: string;
  readonly scheduleId: string;
  readonly scheduledAt: string;
  readonly status: TianmoRunStatus;
  readonly attempt: number;
  readonly leaseOwner?: string;
  readonly leaseExpiresAt?: number;
  readonly checkpoint: Readonly<Record<string, unknown>>;
  readonly error?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly retryAt?: string;
}

export interface TianmoRunEventRecord {
  readonly sequence: number;
  readonly run: TianmoRunRecord;
}

/* ── 行 → 记录 ── */

const iso = (v: Date | string | null | undefined): string | undefined =>
  v == null ? undefined : (typeof v === "string" ? v : v.toISOString());

interface ScheduleRow {
  id: string; enabled: boolean; timezone: string; cron: string;
  source_ids: ReadonlyArray<string>;
  max_items_per_run: number; max_seeds_per_run: number;
  next_run_at: Date | string; last_run_at: Date | string | null;
  catch_up_policy: TianmoCatchUpPolicy; overlap_policy: TianmoOverlapPolicy;
  max_attempts: number; retry_backoff_ms: string | number; freshness_deadline_ms: string | number;
}

/** BIGINT 走 pg 驱动回来是字符串（怕超 Number.MAX_SAFE_INTEGER）。 */
const num = (v: string | number | null | undefined): number => Number(v ?? 0);

function toSchedule(r: ScheduleRow): TianmoScheduleRecord {
  const lastRunAt = iso(r.last_run_at);
  return {
    id: r.id,
    enabled: r.enabled,
    timezone: r.timezone,
    cron: r.cron,
    sourceIds: r.source_ids ?? [],
    maxItemsPerRun: r.max_items_per_run,
    maxSeedsPerRun: r.max_seeds_per_run,
    nextRunAt: iso(r.next_run_at)!,
    ...(lastRunAt ? { lastRunAt } : {}),
    catchUpPolicy: r.catch_up_policy,
    overlapPolicy: r.overlap_policy,
    maxAttempts: r.max_attempts,
    retryBackoffMs: num(r.retry_backoff_ms),
    freshnessDeadlineMs: num(r.freshness_deadline_ms),
  };
}

interface RunRow {
  id: string; schedule_id: string; scheduled_at: Date | string;
  status: TianmoRunStatus; attempt: number;
  lease_owner: string | null; lease_expires_at: string | number | null;
  checkpoint: Record<string, unknown>; error: string | null;
  started_at: Date | string | null; completed_at: Date | string | null; retry_at: Date | string | null;
}

function toRun(r: RunRow): TianmoRunRecord {
  const leaseOwner = r.lease_owner ?? undefined;
  const startedAt = iso(r.started_at);
  const completedAt = iso(r.completed_at);
  const retryAt = iso(r.retry_at);
  return {
    id: r.id,
    scheduleId: r.schedule_id,
    scheduledAt: iso(r.scheduled_at)!,
    status: r.status,
    attempt: r.attempt,
    ...(leaseOwner ? { leaseOwner } : {}),
    ...(r.lease_expires_at != null ? { leaseExpiresAt: num(r.lease_expires_at) } : {}),
    checkpoint: r.checkpoint ?? {},
    ...(r.error ? { error: r.error } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
    ...(retryAt ? { retryAt } : {}),
  };
}

const RUN_COLS = `slug AS id, schedule_id, scheduled_at, status, attempt, lease_owner,
  lease_expires_at, checkpoint, error, started_at, completed_at, retry_at`;

/* ── 入参校验（与老 store 同款，错在调用方就别落库） ── */

function assertId(value: string, name: string): void {
  if (!value.trim()) throw new Error(`${name} is required.`);
  if (!/^[A-Za-z0-9._:-]+$/u.test(value)) throw new Error(`${name} contains unsupported characters.`);
}
function assertTimestamp(value: string, name: string): void {
  if (Number.isNaN(Date.parse(value))) throw new Error(`${name} must be an ISO timestamp.`);
}
function assertPositiveInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer.`);
}

/* ── 计划 ── */

export async function upsertTianmoSchedule(schedule: TianmoScheduleRecord): Promise<void> {
  assertId(schedule.id, "schedule.id");
  assertTimestamp(schedule.nextRunAt, "schedule.nextRunAt");
  if (!schedule.timezone.trim()) throw new Error("schedule.timezone is required.");
  if (!schedule.cron.trim()) throw new Error("schedule.cron is required.");
  if (schedule.sourceIds.length === 0) throw new Error("schedule.sourceIds must not be empty.");
  assertPositiveInt(schedule.maxItemsPerRun, "schedule.maxItemsPerRun");
  assertPositiveInt(schedule.maxSeedsPerRun, "schedule.maxSeedsPerRun");
  assertPositiveInt(schedule.maxAttempts ?? 3, "schedule.maxAttempts");
  if (!Number.isInteger(schedule.retryBackoffMs ?? 60_000) || (schedule.retryBackoffMs ?? 60_000) < 0) {
    throw new Error("schedule.retryBackoffMs must be a non-negative integer.");
  }
  assertPositiveInt(schedule.freshnessDeadlineMs ?? 172_800_000, "schedule.freshnessDeadlineMs");

  await queryStrict(
    `INSERT INTO tianmo_schedule (
       slug, enabled, timezone, cron, source_ids, max_items_per_run, max_seeds_per_run,
       next_run_at, last_run_at, catch_up_policy, overlap_policy,
       max_attempts, retry_backoff_ms, freshness_deadline_ms
     ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (slug) DO UPDATE SET
       enabled = EXCLUDED.enabled, timezone = EXCLUDED.timezone, cron = EXCLUDED.cron,
       source_ids = EXCLUDED.source_ids,
       max_items_per_run = EXCLUDED.max_items_per_run,
       max_seeds_per_run = EXCLUDED.max_seeds_per_run,
       next_run_at = EXCLUDED.next_run_at, last_run_at = EXCLUDED.last_run_at,
       catch_up_policy = EXCLUDED.catch_up_policy, overlap_policy = EXCLUDED.overlap_policy,
       max_attempts = EXCLUDED.max_attempts, retry_backoff_ms = EXCLUDED.retry_backoff_ms,
       freshness_deadline_ms = EXCLUDED.freshness_deadline_ms`,
    [
      schedule.id, schedule.enabled, schedule.timezone, schedule.cron,
      JSON.stringify(schedule.sourceIds), schedule.maxItemsPerRun, schedule.maxSeedsPerRun,
      schedule.nextRunAt, schedule.lastRunAt ?? null,
      schedule.catchUpPolicy ?? "latest", schedule.overlapPolicy ?? "skip",
      schedule.maxAttempts ?? 3, schedule.retryBackoffMs ?? 60_000,
      schedule.freshnessDeadlineMs ?? 172_800_000,
    ],
  );
}

const SCHEDULE_COLS = `slug AS id, enabled, timezone, cron, source_ids, max_items_per_run,
  max_seeds_per_run, next_run_at, last_run_at, catch_up_policy, overlap_policy,
  max_attempts, retry_backoff_ms, freshness_deadline_ms`;

export async function readTianmoSchedule(scheduleId: string): Promise<TianmoScheduleRecord | null> {
  assertId(scheduleId, "scheduleId");
  const rows = await queryStrict<ScheduleRow>(
    `SELECT ${SCHEDULE_COLS} FROM tianmo_schedule WHERE slug = $1`, [scheduleId],
  );
  return rows[0] ? toSchedule(rows[0]) : null;
}

export async function listTianmoSchedules(): Promise<ReadonlyArray<TianmoScheduleRecord>> {
  const rows = await queryStrict<ScheduleRow>(
    `SELECT ${SCHEDULE_COLS} FROM tianmo_schedule ORDER BY next_run_at ASC, slug ASC`, [],
  );
  return rows.map(toSchedule);
}

export async function listDueTianmoSchedules(at: Date): Promise<ReadonlyArray<TianmoScheduleRecord>> {
  const rows = await queryStrict<ScheduleRow>(
    `SELECT ${SCHEDULE_COLS} FROM tianmo_schedule
     WHERE enabled AND next_run_at <= $1 ORDER BY next_run_at ASC, slug ASC`,
    [at.toISOString()],
  );
  return rows.map(toSchedule);
}

export async function advanceTianmoSchedule(
  scheduleId: string, nextRunAt: string, lastRunAt: string,
): Promise<void> {
  assertId(scheduleId, "scheduleId");
  assertTimestamp(nextRunAt, "nextRunAt");
  assertTimestamp(lastRunAt, "lastRunAt");
  const rows = await queryStrict<{ id: string }>(
    "UPDATE tianmo_schedule SET next_run_at = $2, last_run_at = $3 WHERE slug = $1 RETURNING slug AS id",
    [scheduleId, nextRunAt, lastRunAt],
  );
  if (rows.length !== 1) throw new Error(`Tianmo schedule ${scheduleId} not found.`);
}

/* ── 运行 ── */

/** 入队一次运行；同一个 (计划, 时刻) 已存在就返回既有那条（补跑幂等）。 */
export async function enqueueTianmoRun(
  scheduleId: string,
  scheduledAt: string,
  initialCheckpoint: Readonly<Record<string, unknown>> = {},
  idFactory: () => string = randomUUID,
): Promise<TianmoRunRecord> {
  assertId(scheduleId, "scheduleId");
  assertTimestamp(scheduledAt, "scheduledAt");
  if (!(await readTianmoSchedule(scheduleId))) throw new Error(`Tianmo schedule ${scheduleId} not found.`);
  await queryStrict(
    `INSERT INTO tianmo_run (slug, schedule_id, scheduled_at, status, attempt, checkpoint)
     VALUES ($1, $2, $3, 'queued', 0, $4::jsonb)
     ON CONFLICT (schedule_id, scheduled_at) DO NOTHING`,
    [idFactory(), scheduleId, scheduledAt, JSON.stringify(initialCheckpoint)],
  );
  const rows = await queryStrict<RunRow>(
    `SELECT ${RUN_COLS} FROM tianmo_run WHERE schedule_id = $1 AND scheduled_at = $2`,
    [scheduleId, scheduledAt],
  );
  if (!rows[0]) throw new Error(`Tianmo run ${scheduleId}:${scheduledAt} was not persisted.`);
  return toRun(rows[0]);
}

export async function readTianmoRun(runId: string): Promise<TianmoRunRecord | null> {
  assertId(runId, "runId");
  const rows = await queryStrict<RunRow>(`SELECT ${RUN_COLS} FROM tianmo_run WHERE slug = $1`, [runId]);
  return rows[0] ? toRun(rows[0]) : null;
}

export async function listTianmoRuns(options: {
  readonly scheduleId?: string;
  readonly status?: TianmoRunStatus;
  readonly limit: number;
}): Promise<ReadonlyArray<TianmoRunRecord>> {
  assertPositiveInt(options.limit, "Run list limit");
  if (options.scheduleId) assertId(options.scheduleId, "scheduleId");
  /* 两个可选过滤条件用「参数为 NULL 就不过滤」表达，省掉四条分支 SQL —— 老实现
     是 if/else 写四遍同一个 SELECT，加一个过滤条件就要再翻一倍。 */
  const rows = await queryStrict<RunRow>(
    `SELECT ${RUN_COLS} FROM tianmo_run
     WHERE ($1::text IS NULL OR schedule_id = $1)
       AND ($2::text IS NULL OR status = $2)
     ORDER BY scheduled_at DESC, slug ASC LIMIT $3`,
    [options.scheduleId ?? null, options.status ?? null, options.limit],
  );
  return rows.map(toRun);
}

export async function listSuccessfulTianmoRuns(
  scheduleId: string, limit: number,
): Promise<ReadonlyArray<TianmoRunRecord>> {
  assertId(scheduleId, "scheduleId");
  assertPositiveInt(limit, "Successful run limit");
  const rows = await queryStrict<RunRow>(
    `SELECT ${RUN_COLS} FROM tianmo_run
     WHERE schedule_id = $1 AND status = 'succeeded'
     ORDER BY scheduled_at DESC, slug ASC LIMIT $2`,
    [scheduleId, limit],
  );
  return rows.map(toRun);
}

export async function listLatestSuccessfulTianmoRuns(limit: number): Promise<ReadonlyArray<TianmoRunRecord>> {
  assertPositiveInt(limit, "Successful run limit");
  const rows = await queryStrict<RunRow>(
    `SELECT ${RUN_COLS} FROM tianmo_run WHERE status = 'succeeded'
     ORDER BY scheduled_at DESC, slug ASC LIMIT $1`,
    [limit],
  );
  return rows.map(toRun);
}

export async function hasActiveTianmoRun(scheduleId: string, at: Date): Promise<boolean> {
  assertId(scheduleId, "scheduleId");
  const rows = await queryStrict<{ id: string }>(
    `SELECT slug AS id FROM tianmo_run
     WHERE schedule_id = $1 AND status = 'running' AND lease_expires_at > $2 LIMIT 1`,
    [scheduleId, at.getTime()],
  );
  return rows.length > 0;
}

/** 还能再试一次的运行：排队中的、退避到点的、以及**租约过期被丢下的**。 */
export async function listRetryableTianmoRuns(at: Date): Promise<ReadonlyArray<TianmoRunRecord>> {
  // 全库禁 JOIN（用户裁决 2026-09-09）：运行与调度各查各表，按 ID 内存过滤拼装。
  const rows = await queryStrict<RunRow>(
    `SELECT slug AS id, schedule_id, scheduled_at, status, attempt, lease_owner,
       lease_expires_at, checkpoint, error, started_at, completed_at, retry_at
     FROM tianmo_run
     WHERE status = 'queued'
        OR (status = 'failed' AND retry_at <= $1)
        OR (status = 'running' AND lease_expires_at <= $2)
     ORDER BY COALESCE(retry_at, scheduled_at) ASC, slug ASC`,
    [at.toISOString(), at.getTime()],
  );
  if (rows.length === 0) return [];
  const scheduleIds = [...new Set(rows.map((row) => row.schedule_id))];
  const schedules = await queryStrict<{ id: string; max_attempts: number }>(
    `SELECT slug AS id, max_attempts FROM tianmo_schedule WHERE slug = ANY($1::text[])`,
    [scheduleIds],
  );
  const maxAttempts = new Map(schedules.map((row) => [row.id, row.max_attempts]));
  return rows
    .filter((row) => row.attempt < (maxAttempts.get(row.schedule_id) ?? 0))
    .map(toRun);
}

/* ── 租约 ── */

/**
 * 抢一次运行。抢到 true，抢不到 false，运行不存在则抛。
 *
 * 全部准入条件都在这条 UPDATE 的 WHERE 里，所以「判断」和「占住」是同一个原子
 * 动作 —— 两个 worker 同时进来，只有一个的 UPDATE 会命中。
 */
export async function claimTianmoRun(
  runId: string, ownerId: string, leaseMs: number, now: Date,
): Promise<boolean> {
  assertId(runId, "runId");
  assertId(ownerId, "ownerId");
  assertPositiveInt(leaseMs, "leaseMs");
  const nowMs = now.getTime();
  /*
   * 准入条件里只有 max_attempts 来自另一张表（tianmo_schedule）。
   * 全库单表查询、不用 JOIN，所以先把它单独读出来，再当参数传进 UPDATE。
   *
   * 这样**不损失该有的原子性**：真正需要互斥的是「谁抢到这条 run」，
   * 而那部分条件（slug、status、lease_expires_at、attempt）全部还在
   * 同一条 UPDATE 的 WHERE 里——两个 worker 同时进来，仍然只有一个命中。
   * 代价只是 max_attempts 可能读到上一瞬间的值：它是调度配置，改动极少，
   * 且改大改小最多影响这一次要不要重试，不会造成重复占用。
   */
  const runRows = await queryStrict<{ schedule_id: string }>(
    "SELECT schedule_id FROM tianmo_run WHERE slug = $1", [runId]);
  const scheduleId = runRows[0]?.schedule_id;
  // 没有这条 run 是调用方的 bug，和「这次抢不到」要分开报。
  if (!scheduleId) throw new Error(`Tianmo run ${runId} not found.`);
  const scheduleRows = await queryStrict<{ max_attempts: number }>(
    "SELECT max_attempts FROM tianmo_schedule WHERE slug = $1", [scheduleId]);
  const maxAttempts = scheduleRows[0]?.max_attempts;
  // 调度没了（被删/未建）：原来的写法在 JOIN 上匹配不到，同样是抢不到。
  if (maxAttempts === undefined) return false;

  const rows = await queryStrict<{ id: string }>(
    `UPDATE tianmo_run
     SET status = 'running', attempt = attempt + 1, lease_owner = $2,
         lease_expires_at = $3, started_at = COALESCE(started_at, $4), retry_at = NULL
     WHERE slug = $1
       AND status NOT IN ('succeeded', 'cancelled')
       -- 失败的：次数还没用完、且退避已经到点
       AND NOT (status = 'failed'
                AND (attempt >= $7 OR retry_at IS NULL OR retry_at > $5))
       -- 运行中的：只有租约过期了才能接手，且次数还没用完
       AND NOT (status = 'running'
                AND (COALESCE(lease_expires_at, 0) > $6 OR attempt >= $7))
     RETURNING slug AS id`,
    [runId, ownerId, nowMs + leaseMs, now.toISOString(), now.toISOString(), nowMs, maxAttempts],
  );
  // 0 行就是「这一次不能抢」——「没有这条 run」已经在上面单独报过了。
  return rows.length === 1;
}

export async function renewTianmoLease(
  runId: string, ownerId: string, leaseMs: number, now: Date,
): Promise<boolean> {
  assertId(runId, "runId");
  assertId(ownerId, "ownerId");
  assertPositiveInt(leaseMs, "leaseMs");
  const nowMs = now.getTime();
  const rows = await queryStrict<{ id: string }>(
    `UPDATE tianmo_run SET lease_expires_at = $3
     WHERE slug = $1 AND status = 'running' AND lease_owner = $2 AND lease_expires_at > $4
     RETURNING slug AS id`,
    [runId, ownerId, nowMs + leaseMs, nowMs],
  );
  return rows.length === 1;
}

export async function ownsActiveTianmoLease(
  runId: string, ownerId: string, now: Date,
): Promise<boolean> {
  assertId(runId, "runId");
  assertId(ownerId, "ownerId");
  const rows = await queryStrict<{ id: string }>(
    `SELECT slug AS id FROM tianmo_run
     WHERE slug = $1 AND status = 'running' AND lease_owner = $2 AND lease_expires_at > $3`,
    [runId, ownerId, now.getTime()],
  );
  return rows.length === 1;
}

export async function updateTianmoCheckpoint(
  runId: string, ownerId: string, checkpoint: Readonly<Record<string, unknown>>, now: Date,
): Promise<void> {
  assertId(runId, "runId");
  assertId(ownerId, "ownerId");
  const rows = await queryStrict<{ id: string }>(
    `UPDATE tianmo_run SET checkpoint = $3::jsonb
     WHERE slug = $1 AND status = 'running' AND lease_owner = $2 AND lease_expires_at > $4
     RETURNING slug AS id`,
    [runId, ownerId, JSON.stringify(checkpoint), now.getTime()],
  );
  if (rows.length !== 1) throw new Error(`Tianmo run ${runId} does not hold an active lease for ${ownerId}.`);
}

/**
 * 记一次失败。退避是**指数**的：第 n 次失败等 backoff × 2^(n-1)。
 * `retryable: false` 表示这个错重试也没用（比如源站永久 404），不排重试。
 */
export async function failTianmoRun(
  runId: string,
  ownerId: string,
  checkpoint: Readonly<Record<string, unknown>>,
  error: string,
  now: Date,
  options?: { readonly retryable?: boolean },
): Promise<void> {
  assertId(runId, "runId");
  assertId(ownerId, "ownerId");
  if (!error.trim()) throw new Error("Tianmo run failure requires an error.");
  // 全库禁 JOIN：运行与调度各查各表，按 ID 拼装。
  const runRows = await queryStrict<{ schedule_id: string; attempt: number }>(
    `SELECT schedule_id, attempt FROM tianmo_run
      WHERE slug = $1 AND status = 'running' AND lease_owner = $2 AND lease_expires_at > $3`,
    [runId, ownerId, now.getTime()],
  );
  if (!runRows[0]) throw new Error(`Tianmo run ${runId} does not hold an active lease for ${ownerId}.`);
  const attempt = runRows[0].attempt || 1;
  const scheduleRows = await queryStrict<{ retry_backoff_ms: string | number }>(
    `SELECT retry_backoff_ms FROM tianmo_schedule WHERE slug = $1`,
    [runRows[0].schedule_id],
  );
  const retryBackoffMs = num(scheduleRows[0]?.retry_backoff_ms ?? 0);
  const retryAt = options?.retryable === false
    ? null
    : new Date(now.getTime() + retryBackoffMs * 2 ** Math.max(0, attempt - 1)).toISOString();

  const updated = await queryStrict<{ id: string }>(
    `UPDATE tianmo_run SET status = 'failed', checkpoint = $3::jsonb, error = $4,
       completed_at = $5, retry_at = $6, lease_owner = NULL, lease_expires_at = NULL
     WHERE slug = $1 AND status = 'running' AND lease_owner = $2 AND lease_expires_at > $7
     RETURNING slug AS id`,
    [runId, ownerId, JSON.stringify(checkpoint), error, now.toISOString(), retryAt, now.getTime()],
  );
  if (updated.length !== 1) throw new Error(`Tianmo run ${runId} lost its active lease before failure was persisted.`);
}

export async function completeTianmoRun(
  runId: string,
  ownerId: string,
  status: Exclude<TianmoRunStatus, "queued" | "running">,
  checkpoint: Readonly<Record<string, unknown>>,
  now: Date,
  error?: string,
): Promise<void> {
  assertId(runId, "runId");
  assertId(ownerId, "ownerId");
  if (status === "succeeded" && error) throw new Error("A succeeded run cannot carry an error.");
  const rows = await queryStrict<{ id: string }>(
    `UPDATE tianmo_run SET status = $3, checkpoint = $4::jsonb, error = $5,
       completed_at = $6, lease_owner = NULL, lease_expires_at = NULL
     WHERE slug = $1 AND status = 'running' AND lease_owner = $2 AND lease_expires_at > $7
     RETURNING slug AS id`,
    [runId, ownerId, status, JSON.stringify(checkpoint), error ?? null, now.toISOString(), now.getTime()],
  );
  if (rows.length !== 1) throw new Error(`Tianmo run ${runId} does not hold an active lease for ${ownerId}.`);
}

/* ── 事件流 ── */

export async function listTianmoRunEvents(options: {
  readonly after: number;
  readonly limit: number;
}): Promise<ReadonlyArray<TianmoRunEventRecord>> {
  if (!Number.isInteger(options.after) || options.after < 0) {
    throw new Error("Run event cursor must be a non-negative integer.");
  }
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 1_000) {
    throw new Error("Run event limit must be an integer between 1 and 1000.");
  }
  const rows = await queryStrict<RunRow & { sequence: string | number }>(
    `SELECT sequence, run_id AS id, schedule_id, scheduled_at, status, attempt,
       lease_owner, lease_expires_at, checkpoint, error, started_at, completed_at, retry_at
     FROM tianmo_run_event WHERE sequence > $1 ORDER BY sequence ASC LIMIT $2`,
    [options.after, options.limit],
  );
  return rows.map((row) => ({ sequence: num(row.sequence), run: toRun(row) }));
}

export async function tianmoRunEventCursor(): Promise<number> {
  const rows = await queryStrict<{ cursor: string | number }>(
    "SELECT COALESCE(MAX(sequence), 0) AS cursor FROM tianmo_run_event", [],
  );
  return num(rows[0]?.cursor);
}
