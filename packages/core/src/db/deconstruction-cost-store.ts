import { randomUUID } from "node:crypto";
import { z } from "zod";
import { queryStrict, requirePool } from "./pool.js";
import type { DeconstructionExecution, DeconstructionExecutionOrigin } from "../tianwang/masters.js";
import type { CostRecorder } from "../llm/cost-context.js";

export interface CostRunInput {
  slug: string;
  title: string;
  ownerUserId: string | null;
  sourceRevision: string;
  workflowId: string;
  chapterCount: number;
  wordCount: number;
}
export interface CostRunRow {
  id: string;
  slug: string;
  title: string;
  owner_user_id: string | null;
  source_revision: string;
  workflow_id: string;
  chapter_count: number;
  word_count: string;
  status: string;
  started_at: Date;
  finished_at: Date | null;
}
export interface CostCallRow {
  id: string;
  run_id: string;
  logical_call_id: string;
  stage: string;
  substep: string;
  service: string;
  model: string;
  gateway_request_id: string | null;
  status: string;
  prompt_tokens: string | null;
  completion_tokens: string | null;
  cache_read_tokens: string | null;
  cache_write_tokens: string | null;
  reasoning_tokens: string | null;
  total_tokens: string | null;
  estimated_usd: string | null;
  actual_usd: string | null;
  total_usd: string | null;
  note: string;
  voided: boolean;
  started_at: Date;
  duration_ms: string | null;
}
export interface CostStageRow {
  stage: string;
  calls: number;
  failed: number;
  pending: number;
  voided: number;
  tokens: string | null;
  estimatedUsd: string | null;
  actualUsd: string | null;
  totalUsd: string | null;
  excludedUsd: string | null;
}
const money = z
  .string()
  .regex(
    /^(0|[1-9]\d{0,11})(\.\d{1,12})?$/,
    "金额必须是非负十进制字符串，最多12位小数",
  );
export const CostReceiptSchema = z
  .object({
    callId: z.string().uuid(),
    gateway: z.string().trim().min(1).max(200),
    externalId: z.string().trim().min(1).max(200),
    requestId: z.string().min(1).max(200),
    ownerUserId: z.string().min(1).max(200),
    model: z.string().min(1).max(200),
    totalUsd: money,
    actualUsd: money,
  })
  .strict();
export type CostReceiptInput = z.infer<typeof CostReceiptSchema>;
export const CostManagementSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("note"),
      reason: z.string().trim().min(1).max(500),
      note: z.string().max(2000),
    })
    .strict(),
  z
    .object({
      action: z.literal("void"),
      reason: z.string().trim().min(1).max(500),
    })
    .strict(),
  z
    .object({
      action: z.literal("restore"),
      reason: z.string().trim().min(1).max(500),
    })
    .strict(),
]);
export class CostLedgerError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 = 409,
  ) {
    super(message);
  }
}
export function createCostRun(input: CostRunInput): Promise<string>;
export function createCostRun(input: CostRunInput, execution: true): Promise<DeconstructionExecution>;
export async function createCostRun(input: CostRunInput, execution = false): Promise<string | DeconstructionExecution> {
  const id = randomUUID();
  const [created] = await queryStrict<{ started_at: Date }>(
    `INSERT INTO deconstruction_cost_run (id,slug,title,owner_user_id,source_revision,workflow_id,chapter_count,word_count) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING started_at`,
    [
      id,
      input.slug,
      input.title,
      input.ownerUserId,
      input.sourceRevision,
      input.workflowId,
      input.chapterCount,
      input.wordCount,
    ],
  );
  return execution ? { id, startedAt: created!.started_at.toISOString(), status: "running" } : id;
}

/** Latest execution only. The ledger ID, never source/workflow recency, owns progress. */
export async function readDeconstructionExecution(slug: string, id?: string): Promise<DeconstructionExecution | null> {
  const [row] = await queryStrict<{
    id: string; started_at: Date; finished_at: Date | null; status: string;
    activity: Record<string, unknown> | null; origin: DeconstructionExecutionOrigin | null;
    paused?: boolean | null;
  }>(`SELECT r.id,r.started_at,r.finished_at,r.status,activity.data AS activity,
      COALESCE(r.paused,CASE WHEN r.id = latest.id AND b.slug IS NOT NULL
        THEN (b.paused_at IS NOT NULL AND b.paused_at >= r.started_at) ELSE NULL END) AS paused,
      COALESCE(activity.data->'execution'->'origin',binding.origin) AS origin
    FROM (SELECT * FROM deconstruction_cost_run
      WHERE slug=$1 AND ($2::uuid IS NULL OR id=$2::uuid)
      ORDER BY started_at DESC,id DESC LIMIT 1) r
    LEFT JOIN book_catalog b ON b.slug=r.slug
    LEFT JOIN LATERAL (SELECT id FROM deconstruction_cost_run WHERE slug=r.slug
      ORDER BY started_at DESC,id DESC LIMIT 1) latest ON true
    LEFT JOIN LATERAL (SELECT data FROM workbench_events e
      WHERE e.book_id=r.slug AND e.event='deconstruction:activity'
        AND e.data->'execution'->>'id'=r.id::text
        AND COALESCE(e.data->>'kind','')<>'run.released'
      ORDER BY e.sequence DESC LIMIT 1) activity ON true
    LEFT JOIN LATERAL (SELECT jsonb_build_object('sessionId',a.session_id,'runId',a.slug,'callId',task->>'callId') AS origin
      FROM agent_run a CROSS JOIN LATERAL jsonb_array_elements(COALESCE(a.checkpoint->'externalTasks','[]'::jsonb)) task
      WHERE a.owner_id=r.owner_user_id AND activity.data->'execution'->'origin' IS NULL
        AND task->>'kind'='deconstruction' AND task->>'resourceId'=r.slug
        AND task->'metadata'->>'executionId'=r.id::text
      ORDER BY a.session_id,a.id DESC LIMIT 1) binding ON true
    `, [slug, id ?? null]);
  if (!row || !["running", "completed", "partial", "failed"].includes(row.status)) return null;
  const activity = row.activity;
  return { id: row.id, startedAt: row.started_at.toISOString(), status: row.status as DeconstructionExecution["status"],
    ...(typeof row.paused === "boolean" || row.paused === null ? { paused: row.paused } : {}),
    ...(row.finished_at ? { finishedAt: row.finished_at.toISOString() } : {}),
    ...(row.origin ? { origin: row.origin } : {}),
    ...(typeof activity?.label === "string" && typeof activity.at === "string" ? { operation: {
      label: activity.label, at: activity.at,
      ...(typeof activity.detail === "string" ? { detail: activity.detail } : {}),
      ...(typeof activity.stage === "string" ? { stage: activity.stage } : {}),
      ...(typeof activity.kind === "string" ? { kind: activity.kind } : {}),
    } } : {}),
  };
}
export async function finishCostRun(
  id: string,
  status: "completed" | "partial" | "failed",
  paused?: boolean,
): Promise<void> {
  await queryStrict(
    `UPDATE deconstruction_cost_run r SET status=$2,finished_at=now(),
      paused=CASE WHEN $2='partial' THEN COALESCE($3::boolean,
        (SELECT b.paused_at IS NOT NULL AND b.paused_at >= r.started_at FROM book_catalog b WHERE b.slug=r.slug))
        ELSE false END
      WHERE r.id=$1 AND r.status='running'`,
    [id, status, paused ?? null],
  );
}
export const costRecorder: CostRecorder = {
  async start(a) {
    await queryStrict(
      `INSERT INTO deconstruction_cost_call (id,run_id,logical_call_id,stage,substep,service,model) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [a.id, a.runId, a.logicalCallId, a.stage, a.substep, a.service, a.model],
    );
  },
  async gateway(id, requestId) {
    await queryStrict(
      `UPDATE deconstruction_cost_call SET gateway_request_id=$2 WHERE id=$1`,
      [id, requestId],
    );
  },
  async finish(id, r) {
    const u = r.usage;
    const estimated =
      u?.cost?.status === "priced"
        ? u.cost.totalUsd
        : u?.cost?.status === "not_billed"
          ? 0
          : null;
    await queryStrict(
      `UPDATE deconstruction_cost_call SET status=$2,duration_ms=$3,finished_at=now(),prompt_tokens=$4,completion_tokens=$5,cache_read_tokens=$6,cache_write_tokens=$7,reasoning_tokens=$8,total_tokens=$9,estimated_usd=$10 WHERE id=$1`,
      [
        id,
        r.status,
        r.durationMs,
        u?.promptTokens ?? null,
        u?.completionTokens ?? null,
        u?.cacheReadTokens ?? null,
        u?.cacheWriteTokens ?? null,
        u?.reasoningTokens ?? null,
        u?.totalTokens ?? null,
        estimated,
      ],
    );
  },
};
export async function listCostRuns(q: string, limit: number, offset: number) {
  const where = `WHERE ($1='' OR title ILIKE '%'||$1||'%' OR slug ILIKE '%'||$1||'%')`;
  const [count] = await queryStrict<{ n: string }>(
    `SELECT count(*) AS n FROM deconstruction_cost_run ${where}`,
    [q],
  );
  const rows = await queryStrict<CostRunRow>(
    `SELECT * FROM deconstruction_cost_run ${where} ORDER BY started_at DESC,id LIMIT $2 OFFSET $3`,
    [q, limit, offset],
  );
  return { total: Number(count.n), rows };
}
export async function costRunDetail(id: string) {
  const [run] = await queryStrict<CostRunRow>(
    `SELECT * FROM deconstruction_cost_run WHERE id=$1`,
    [id],
  );
  if (!run) return null;
  const stages = await queryStrict<CostStageRow>(
    `SELECT stage,
    count(*) FILTER (WHERE NOT voided)::int AS calls,
    count(*) FILTER (WHERE NOT voided AND status='failed')::int AS failed,
    count(*) FILTER (WHERE NOT voided AND actual_usd IS NULL)::int AS pending,
    count(*) FILTER (WHERE voided)::int AS voided,
    sum(total_tokens) FILTER (WHERE NOT voided)::text AS tokens,
    sum(estimated_usd) FILTER (WHERE NOT voided)::text AS "estimatedUsd",
    sum(actual_usd) FILTER (WHERE NOT voided)::text AS "actualUsd",
    sum(total_usd) FILTER (WHERE NOT voided)::text AS "totalUsd",
    sum(actual_usd) FILTER (WHERE voided)::text AS "excludedUsd"
    FROM deconstruction_cost_call WHERE run_id=$1 GROUP BY stage ORDER BY min(started_at)`,
    [id],
  );
  // PostgreSQL performs decimal summation; never sum USD with JS floating point.
  const totals = await sumCostRuns([id]);
  const bookRuns = await queryStrict<{ id: string }>(
    `SELECT id FROM deconstruction_cost_run WHERE slug=$1`,
    [run.slug],
  );
  const bookTotals =
    bookRuns.length === 1
      ? totals
      : await sumCostRuns(bookRuns.map((row) => row.id));
  return { run, stages, totals, bookTotals, bookRunCount: bookRuns.length };
}
export async function listCostCalls(
  runId: string,
  filter: {
    stage: string;
    q: string;
    state: string;
    limit: number;
    offset: number;
  },
) {
  const params = [runId, filter.stage, filter.q, filter.state];
  const where = `WHERE run_id=$1 AND ($2='' OR stage=$2) AND ($3='' OR gateway_request_id ILIKE '%'||$3||'%' OR id::text=$3)
    AND ($4='' OR ($4='pending' AND actual_usd IS NULL AND NOT voided) OR ($4='confirmed' AND actual_usd IS NOT NULL AND NOT voided) OR ($4='voided' AND voided) OR ($4='failed' AND status='failed'))`;
  const [count] = await queryStrict<{ n: string }>(
    `SELECT count(*) AS n FROM deconstruction_cost_call ${where}`,
    params,
  );
  const rows = await queryStrict<CostCallRow>(
    `SELECT * FROM deconstruction_cost_call ${where} ORDER BY started_at DESC,id LIMIT $5 OFFSET $6`,
    [...params, filter.limit, filter.offset],
  );
  return { total: Number(count.n), rows };
}
export async function getCostCall(id: string) {
  const [call] = await queryStrict<CostCallRow>(
    `SELECT * FROM deconstruction_cost_call WHERE id=$1`,
    [id],
  );
  if (!call) return null;
  const [receipt] = await queryStrict<Record<string, unknown>>(
    `SELECT * FROM deconstruction_cost_receipt WHERE call_id=$1`,
    [id],
  );
  const audit = await queryStrict<Record<string, unknown>>(
    `SELECT * FROM deconstruction_cost_audit WHERE call_id=$1 ORDER BY id DESC`,
    [id],
  );
  return { call, receipt: receipt ?? null, audit };
}
async function transaction<T>(
  fn: (db: import("pg").PoolClient) => Promise<T>,
): Promise<T> {
  const db = await requirePool().connect();
  try {
    await db.query("BEGIN");
    const value = await fn(db);
    await db.query("COMMIT");
    return value;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
export async function manageCostCall(
  id: string,
  raw: z.infer<typeof CostManagementSchema>,
  actor: string,
) {
  const input = CostManagementSchema.parse(raw);
  return transaction(async (db) => {
    const row = (
      await db.query<CostCallRow>(
        `SELECT * FROM deconstruction_cost_call WHERE id=$1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (!row) throw new CostLedgerError("调用记录不存在", 404);
    const before = { note: row.note, voided: row.voided };
    const after = {
      note: input.action === "note" ? input.note : row.note,
      voided:
        input.action === "void"
          ? true
          : input.action === "restore"
            ? false
            : row.voided,
    };
    await db.query(
      `UPDATE deconstruction_cost_call SET note=$2,voided=$3 WHERE id=$1`,
      [id, after.note, after.voided],
    );
    await db.query(
      `INSERT INTO deconstruction_cost_audit (call_id,actor,action,reason,before_value,after_value) VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        id,
        actor,
        input.action,
        input.reason,
        JSON.stringify(before),
        JSON.stringify(after),
      ],
    );
    return after;
  });
}
export async function importCostReceipts(
  raw: CostReceiptInput[],
  actor: string,
  reason: string,
) {
  const rows = z.array(CostReceiptSchema).min(1).max(500).parse(raw);
  z.string().trim().min(1).max(500).parse(reason);
  return transaction(async (db) => {
    let imported = 0;
    // Stable lock order avoids deadlocks between overlapping imports.
    for (const r of [...rows].sort((a, b) =>
      a.callId.localeCompare(b.callId),
    )) {
      const call = (
        await db.query<CostCallRow>(
          `SELECT * FROM deconstruction_cost_call WHERE id=$1 FOR UPDATE`,
          [r.callId],
        )
      ).rows[0];
      if (!call) throw new CostLedgerError("调用记录不存在", 404);
      const run = (
        await db.query<CostRunRow>(
          `SELECT * FROM deconstruction_cost_run WHERE id=$1`,
          [call.run_id],
        )
      ).rows[0];
      if (
        call.gateway_request_id !== r.requestId ||
        call.model !== r.model ||
        run?.owner_user_id !== r.ownerUserId
      )
        throw new CostLedgerError("请求编号、模型或属主不匹配，未导入");
      const existing = (
        await db.query(
          `SELECT *, total_usd=$2::numeric AND actual_usd=$3::numeric AS same_amount FROM deconstruction_cost_receipt WHERE call_id=$1`,
          [r.callId, r.totalUsd, r.actualUsd],
        )
      ).rows[0];
      if (existing) {
        if (
          existing.gateway !== r.gateway ||
          existing.external_id !== r.externalId ||
          existing.request_id !== r.requestId ||
          !existing.same_amount
        )
          throw new CostLedgerError("账单冲突，原始回执不可覆盖");
        continue;
      }
      const used = (
        await db.query(
          `SELECT call_id FROM deconstruction_cost_receipt WHERE (gateway=$1 AND external_id=$2) OR request_id=$3`,
          [r.gateway, r.externalId, r.requestId],
        )
      ).rows[0];
      if (used) throw new CostLedgerError("账单已被其他调用使用，存在冲突");
      await db.query(
        `INSERT INTO deconstruction_cost_receipt (call_id,gateway,external_id,request_id,owner_user_id,model,total_usd,actual_usd,imported_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          r.callId,
          r.gateway,
          r.externalId,
          r.requestId,
          r.ownerUserId,
          r.model,
          r.totalUsd,
          r.actualUsd,
          actor,
        ],
      );
      await db.query(
        `UPDATE deconstruction_cost_call SET total_usd=$2,actual_usd=$3 WHERE id=$1`,
        [r.callId, r.totalUsd, r.actualUsd],
      );
      await db.query(
        `INSERT INTO deconstruction_cost_audit (call_id,actor,action,reason,after_value) VALUES ($1,$2,'receipt',$3,$4)`,
        [r.callId, actor, reason, JSON.stringify(r)],
      );
      imported++;
    }
    return { imported, unchanged: rows.length - imported };
  });
}

async function sumCostRuns(
  ids: string[],
): Promise<Omit<CostStageRow, "stage">> {
  const [totals] = await queryStrict<Omit<CostStageRow, "stage">>(
    `SELECT
    count(*) FILTER (WHERE NOT voided)::int AS calls,
    count(*) FILTER (WHERE NOT voided AND status='failed')::int AS failed,
    count(*) FILTER (WHERE NOT voided AND actual_usd IS NULL)::int AS pending,
    count(*) FILTER (WHERE voided)::int AS voided,
    sum(total_tokens) FILTER (WHERE NOT voided)::text AS tokens,
    sum(estimated_usd) FILTER (WHERE NOT voided)::text AS "estimatedUsd",
    sum(actual_usd) FILTER (WHERE NOT voided)::text AS "actualUsd",
    sum(total_usd) FILTER (WHERE NOT voided)::text AS "totalUsd",
    sum(actual_usd) FILTER (WHERE voided)::text AS "excludedUsd"
    FROM deconstruction_cost_call WHERE run_id=ANY($1::uuid[])`,
    [ids],
  );
  return totals;
}
