/**
 * llm_call_log 写入。由 studio 启动时注册为 core 的 LlmCallSink；
 * 调用方不等待、失败只告警（见 llm/call-log.ts）。
 */
import { queryStrict } from "./pool.js";
import type { LlmCallRecord, LlmCallDiagnostics } from "../llm/call-log.js";

/**
 * 观测日志保留期（天）：SKOOB_LLM_CALL_LOG_RETENTION_DAYS，默认 90，0 = 不清理。
 * 这是调用观测表，不是记忆/业务数据——「不删数据」原则不适用；不清理则表无界增长。
 */
const DEFAULT_RETENTION_DAYS = 90;
/** 清理节流：最多每 6 小时跑一次，搭写入的便车，不另起定时器。 */
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
let lastPruneAt = 0;

export function llmCallLogRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SKOOB_LLM_CALL_LOG_RETENTION_DAYS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_RETENTION_DAYS;
  const days = Number(raw);
  return Number.isFinite(days) && days >= 0 ? Math.floor(days) : DEFAULT_RETENTION_DAYS;
}

/** 删除保留期之前的行（走 llm_call_log_time 索引）。返回删除行数。 */
export async function pruneLlmCallLogs(retentionDays = llmCallLogRetentionDays()): Promise<number> {
  if (retentionDays <= 0) return 0;
  const rows = await queryStrict<{ deleted: string | number }>(
    `WITH gone AS (DELETE FROM llm_call_log WHERE started_at < now() - make_interval(days => $1) RETURNING 1)
     SELECT count(*) AS deleted FROM gone`,
    [retentionDays],
  );
  return toNumber(rows[0]?.deleted);
}

function maybePrune(): void {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  void pruneLlmCallLogs().catch((error: unknown) => {
    console.warn(`[llm-call-log] 保留期清理失败（不影响调用）：${error instanceof Error ? error.message : String(error)}`);
  });
}

/** node-pg 把 bigint/numeric 解析成字符串（全仓未设 setTypeParser）：聚合列一律在这里转数字。 */
function toNumber(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function toNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : toNumber(value);
}

/**
 * 缓存命中率 = cache_read / (fresh_prompt + cache_read + cache_write)。
 * prompt_tokens 落库的是**扣除缓存后的新鲜输入**（usage-cost.ts llmUsageFromNativeTokens），
 * 直接 cache_read / prompt 会超过 100%。
 */
export function cacheHitRatio(promptTokens: number, cacheReadTokens: number, cacheWriteTokens: number): number {
  const totalInput = promptTokens + cacheReadTokens + cacheWriteTokens;
  return totalInput > 0 ? cacheReadTokens / totalInput : 0;
}

export async function insertLlmCallLog(record: LlmCallRecord & { readonly ownerUserId?: string | null }): Promise<void> {
  maybePrune();
  const usage = record.usage;
  await queryStrict(
    `INSERT INTO llm_call_log (started_at, duration_ms, owner_user_id, book_id, workflow_id, step, step_id, node, site,
       service, model, status, error, prompt_tokens, cache_read_tokens, cache_write_tokens, completion_tokens,
       reasoning_tokens, gateway_request_id, call_id, attempt, stage, chapter_number, diagnostics)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24::jsonb)`,
    [
      record.startedAt, Math.max(0, Math.round(record.durationMs)), record.ownerUserId ?? null,
      record.bookId ?? null, record.workflowId ?? null, record.step ?? null, record.stepId ?? null,
      record.node ?? null, record.site ?? null, record.service, record.model, record.status,
      record.error ?? null, usage?.promptTokens ?? null, usage?.cacheReadTokens ?? null,
      usage?.cacheWriteTokens ?? null, usage?.completionTokens ?? null, usage?.reasoningTokens ?? null,
      record.gatewayRequestId ?? null,
      record.callId, record.attempt ?? null, record.stage ?? null, record.chapterNumber ?? null, record.diagnostics ? JSON.stringify(record.diagnostics) : null,
    ],
  );
}

// ---------------------------------------------------------------------------
// 查询端：只读查询（list + aggregate）。审计文档 ROI-1——"账本只写不读，埋点白送"。
// ---------------------------------------------------------------------------

export interface ListLlmCallLogOptions {
  readonly limit?: number;
  readonly offset?: number;
  readonly node?: string;
  readonly bookId?: string;
  readonly workflowId?: string;
  readonly stepId?: string;
  readonly attempt?: number;
  readonly stage?: string;
  readonly chapterNumber?: number;
  readonly step?: string;
  readonly service?: string;
  readonly model?: string;
  readonly status?: "succeeded" | "failed";
  readonly startedAfter?: Date;
  readonly startedBefore?: Date;
}

export interface LlmCallLogRow {
  readonly diagnostics: LlmCallDiagnostics | null;
  readonly id: number;
  readonly callId: string | null;
  readonly attempt: number | null;
  readonly stage: string | null;
  readonly chapterNumber: number | null;
  readonly costStatus: "unpriced";
  readonly startedAt: string;
  readonly durationMs: number;
  readonly ownerUserId: string | null;
  readonly bookId: string | null;
  readonly workflowId: string | null;
  readonly step: string | null;
  readonly stepId: string | null;
  readonly node: string | null;
  readonly site: string | null;
  readonly service: string;
  readonly model: string;
  readonly status: "succeeded" | "failed";
  readonly error: string | null;
  readonly promptTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly completionTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly gatewayRequestId: string | null;
}

/** 聚合/列表未给时间范围时的默认回看窗口：避免每次打开看板都全表扫描。 */
export const DEFAULT_LLM_CALL_LOG_WINDOW_DAYS = 30;

function defaultStartedAfter(after: Date | undefined, before: Date | undefined): Date | undefined {
  if (after || before) return after;
  return new Date(Date.now() - DEFAULT_LLM_CALL_LOG_WINDOW_DAYS * 86_400_000);
}

function callFilters(options: ListLlmCallLogOptions): { where: string; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];
  const add = (column: string, value: unknown, operator = "=") => {
    if (value === undefined || value === null || value === "") return;
    params.push(value);
    conditions.push(`${column} ${operator} $${params.length}`);
  };
  add("node", options.node);
  add("book_id", options.bookId);
  add("workflow_id", options.workflowId);
  add("step", options.step);
  add("step_id", options.stepId);
  add("attempt", options.attempt);
  add("stage", options.stage);
  add("chapter_number", options.chapterNumber);
  add("service", options.service);
  add("model", options.model);
  add("status", options.status);
  add("started_at", defaultStartedAfter(options.startedAfter, options.startedBefore), ">=");
  add("started_at", options.startedBefore, "<=");
  return { where: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "", params };
}

/** 只读查询：按多维过滤取物理调用行。默认 100 条、最近 30 天，时间倒序。 */
export async function listLlmCallLogs(options: ListLlmCallLogOptions = {}): Promise<readonly LlmCallLogRow[]> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const offset = Math.max(options.offset ?? 0, 0);
  const { where, params } = callFilters(options);
  let p = params.length + 1;
  const rows: readonly Record<string, unknown>[] = await queryStrict<Record<string, unknown>>(
    `SELECT * FROM llm_call_log ${where} ORDER BY started_at DESC LIMIT $${p++} OFFSET $${p++}`,
    [...params, limit, offset],
  );
  return rows.map(row => ({
    id: toNumber(row.id),
    diagnostics: row.diagnostics as LlmCallDiagnostics | null ?? null,
    callId: (row.call_id as string | undefined) ?? null,
    attempt: toNullableNumber(row.attempt),
    stage: (row.stage as string | undefined) ?? null,
    chapterNumber: toNullableNumber(row.chapter_number),
    costStatus: "unpriced",
    startedAt: (row.started_at as Date).toISOString(),
    durationMs: toNumber(row.duration_ms),
    ownerUserId: row.owner_user_id as string | null,
    bookId: row.book_id as string | null,
    workflowId: row.workflow_id as string | null,
    step: row.step as string | null,
    stepId: row.step_id as string | null,
    node: row.node as string | null,
    site: row.site as string | null,
    service: row.service as string,
    model: row.model as string,
    status: row.status as "succeeded" | "failed",
    error: row.error as string | null,
    promptTokens: toNullableNumber(row.prompt_tokens),
    cacheReadTokens: toNullableNumber(row.cache_read_tokens),
    cacheWriteTokens: toNullableNumber(row.cache_write_tokens),
    completionTokens: toNullableNumber(row.completion_tokens),
    reasoningTokens: toNullableNumber(row.reasoning_tokens),
    gatewayRequestId: row.gateway_request_id as string | null,
  }));
}

export interface LlmCallLogAggregate {
  readonly groupKey: string;
  readonly groupValue: string | null;
  readonly callCount: number;
  readonly successCount: number;
  readonly failCount: number;
  readonly knownUsageCount: number;
  readonly missingUsageCount: number;
  readonly knownSuccessUsageCount: number;
  readonly knownFailedUsageCount: number;
  readonly usageCoverage: number;
  /** 调用观测尚无金额来源，不能据 token 将实扣或估算当零。 */
  readonly costStatus: "unpriced";
  readonly knownCost: null;
  readonly unpricedCallCount: number;
  /** 新鲜输入（不含缓存读写）。 */
  readonly totalPromptTokens: number;
  /** 全部输入 = 新鲜 + 缓存读 + 缓存写。 */
  readonly totalInputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly totalCacheWriteTokens: number;
  readonly totalCompletionTokens: number;
  readonly totalReasoningTokens: number;
  readonly avgDurationMs: number;
  /** cache_read / totalInputTokens（0..1）；输入为 0 时返回 0。 */
  readonly cacheHitRate: number;
}

export const LLM_CALL_AGGREGATE_GROUPS = ["node", "step", "book_id", "service", "model", "workflow_id", "step_id", "attempt", "stage", "chapter_number"] as const;
type AggregateGroup = typeof LLM_CALL_AGGREGATE_GROUPS[number];

/**
 * 只读聚合：按 groupBy 维度汇总 token 消耗 + 缓存命中率 + 失败数。
 * 用于审计文档说的「按 node / book_id / 时段聚合 cache_read_tokens」。
 */
export async function aggregateLlmCallLogs(
  groupBy: AggregateGroup,
  options: ListLlmCallLogOptions & { readonly after?: Date; readonly before?: Date } = {},
): Promise<readonly LlmCallLogAggregate[]> {
  if (!(LLM_CALL_AGGREGATE_GROUPS as readonly string[]).includes(groupBy)) throw new Error("Invalid LLM call group");
  const { where, params } = callFilters({ ...options, startedAfter: options.startedAfter ?? options.after, startedBefore: options.startedBefore ?? options.before });
  const known = "prompt_tokens IS NOT NULL AND completion_tokens IS NOT NULL";
  const sql = `
    SELECT ${groupBy} AS group_value,
           COUNT(*) AS call_count,
           COUNT(*) FILTER (WHERE status = 'succeeded') AS success_count,
           COUNT(*) FILTER (WHERE status = 'failed') AS fail_count,
           COUNT(*) FILTER (WHERE ${known}) AS known_usage_count,
           COUNT(*) FILTER (WHERE NOT (${known})) AS missing_usage_count,
           COUNT(*) FILTER (WHERE status = 'succeeded' AND ${known}) AS known_success_usage_count,
           COUNT(*) FILTER (WHERE status = 'failed' AND ${known}) AS known_failed_usage_count,
           COALESCE(SUM(prompt_tokens), 0) AS total_prompt,
           COALESCE(SUM(cache_read_tokens), 0) AS total_cache_read,
           COALESCE(SUM(cache_write_tokens), 0) AS total_cache_write,
           COALESCE(SUM(completion_tokens), 0) AS total_completion,
           COALESCE(SUM(reasoning_tokens), 0) AS total_reasoning,
           COALESCE(AVG(duration_ms), 0) AS avg_duration
    FROM llm_call_log
    ${where}
    GROUP BY ${groupBy}
    ORDER BY COALESCE(SUM(prompt_tokens), 0) + COALESCE(SUM(cache_read_tokens), 0) + COALESCE(SUM(cache_write_tokens), 0) DESC
  `;
  const rows: readonly Record<string, unknown>[] = await queryStrict<Record<string, unknown>>(sql, params);
  return rows.map(row => {
    const totalPrompt = toNumber(row.total_prompt);
    const cacheRead = toNumber(row.total_cache_read);
    const cacheWrite = toNumber(row.total_cache_write);
    return {
      groupKey: groupBy,
      groupValue: row.group_value == null ? null : String(row.group_value),
      callCount: toNumber(row.call_count),
      successCount: toNumber(row.success_count),
      failCount: toNumber(row.fail_count),
      knownUsageCount: toNumber(row.known_usage_count),
      missingUsageCount: toNumber(row.missing_usage_count),
      knownSuccessUsageCount: toNumber(row.known_success_usage_count),
      knownFailedUsageCount: toNumber(row.known_failed_usage_count),
      usageCoverage: toNumber(row.call_count) > 0 ? toNumber(row.known_usage_count) / toNumber(row.call_count) : 0,
      costStatus: "unpriced",
      knownCost: null,
      unpricedCallCount: toNumber(row.call_count),
      totalPromptTokens: totalPrompt,
      totalInputTokens: totalPrompt + cacheRead + cacheWrite,
      totalCacheReadTokens: cacheRead,
      totalCacheWriteTokens: cacheWrite,
      totalCompletionTokens: toNumber(row.total_completion),
      totalReasoningTokens: toNumber(row.total_reasoning),
      avgDurationMs: Math.round(toNumber(row.avg_duration)),
      cacheHitRate: cacheHitRatio(totalPrompt, cacheRead, cacheWrite),
    };
  });
}

// ---------------------------------------------------------------------------
// 成本递减曲线（docs/product-positioning.md 第四节第 3 条）：同一本书越往后写，每章可计费 token 应持平或下降。
// ---------------------------------------------------------------------------

/** 调用归到哪一段：角色进化 / 仿真 / 规划 / 正文 / 结算审校 / 其他。node 比 step 更具体，优先按 node 判。 */
const CURVE_PHASE_SQL = `CASE
  WHEN stage = 'sim.agent-evolve' THEN 'evolution'
  WHEN node LIKE 'sim.%' OR stage = 'chapter.simulation' THEN 'simulation'
  WHEN stage IN ('chapter.settle', 'chapter.validate') OR stage LIKE 'chapter.review%' OR stage LIKE 'chapter.audit%' THEN 'settle'
  WHEN stage LIKE 'chapter.%' OR step = 'chapter_write' THEN 'writing'
  WHEN step IN ('chapter_plan', 'outline', 'worldview', 'foundation') THEN 'planning'
  ELSE 'other' END`;

export interface ChapterCostPoint {
  readonly chapterNumber: number;
  readonly phase: "evolution" | "simulation" | "planning" | "writing" | "settle" | "other";
  readonly callCount: number;
  /** 可计费 token = 新鲜输入 + 缓存写 + 输出；缓存读按折扣价，单列。 */
  readonly billableTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheHitRate: number;
}

/** 一本书按章 × 阶段的成本曲线；不设默认时间窗（整本书的历史都要看）。 */
export async function chapterCostCurve(bookId: string): Promise<readonly ChapterCostPoint[]> {
  const rows = await queryStrict<Record<string, unknown>>(
    `SELECT chapter_number, ${CURVE_PHASE_SQL} AS phase,
            COUNT(*) AS call_count,
            COALESCE(SUM(prompt_tokens), 0) AS prompt,
            COALESCE(SUM(cache_read_tokens), 0) AS cache_read,
            COALESCE(SUM(cache_write_tokens), 0) AS cache_write,
            COALESCE(SUM(completion_tokens), 0) AS completion
     FROM llm_call_log
     WHERE book_id = $1 AND chapter_number IS NOT NULL
     GROUP BY chapter_number, phase
     ORDER BY chapter_number, phase`,
    [bookId],
  );
  return rows.map(row => {
    const prompt = toNumber(row.prompt);
    const cacheRead = toNumber(row.cache_read);
    const cacheWrite = toNumber(row.cache_write);
    return {
      chapterNumber: toNumber(row.chapter_number),
      phase: String(row.phase) as ChapterCostPoint["phase"],
      callCount: toNumber(row.call_count),
      billableTokens: prompt + cacheWrite + toNumber(row.completion),
      cacheReadTokens: cacheRead,
      cacheHitRate: cacheHitRatio(prompt, cacheRead, cacheWrite),
    };
  });
}
