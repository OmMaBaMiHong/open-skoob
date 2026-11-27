import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { assertTaskTreeActive, type AgentSubtaskLease } from "./agent-subtask-store.js";

export interface AgentBudgetLimits {
  maxRequests: number;
  maxTokens: number;
  maxConcurrent: number;
  maxRuntimeMs: number;
  maxDepth?: number;
  maxFanout?: number;
  maxLiveNodes?: number;
}

export interface AgentBudgetReceipt {
  id: string;
  status: "active" | "cancelled" | "expired";
  limits: AgentBudgetLimits;
  requestsUsed: number;
  requestsRemaining: number;
  tokensSpent: string;
  tokensReserved: string;
  tokensRemaining: string;
  activeRequests: number;
  pricingStatus: "unpriced";
}

export interface AgentBudgetReservation {
  token: string;
  logicalCallId: string;
  reservedTokens: number;
  receipt: AgentBudgetReceipt;
}

export type AgentBudgetFinish =
  | { status: "settled"; actualTokens: number }
  | { status: "uncertain" }
  | { status: "released" };

type BudgetRow = Record<string, unknown>;

function positiveSafeInteger(value: number, name: string, maximum = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new Error(`BUDGET_LIMIT_INVALID: ${name}`);
  }
}

function validateLimits(limits: AgentBudgetLimits): void {
  if (!limits || typeof limits !== "object") throw new Error("BUDGET_LIMIT_INVALID");
  positiveSafeInteger(limits.maxRequests, "maxRequests", 2_147_483_647);
  positiveSafeInteger(limits.maxTokens, "maxTokens");
  positiveSafeInteger(limits.maxConcurrent, "maxConcurrent", 2_147_483_647);
  positiveSafeInteger(limits.maxRuntimeMs, "maxRuntimeMs");
  positiveSafeInteger(limits.maxDepth ?? 2, "maxDepth", 32);
  positiveSafeInteger(limits.maxFanout ?? 4, "maxFanout", 1024);
  positiveSafeInteger(limits.maxLiveNodes ?? 12, "maxLiveNodes", 4096);
  if (limits.maxConcurrent > limits.maxRequests) throw new Error("BUDGET_LIMIT_INVALID: maxConcurrent");
}

function validateId(value: string, name: string): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 512 || value.includes("\0")) {
    throw new Error(`BUDGET_INPUT_INVALID: ${name}`);
  }
}

function validateLogicalCallId(value: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error("BUDGET_INPUT_INVALID: logicalCallId");
  }
}

function validateTokenCount(value: number, name: string, allowZero = false): void {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new Error(`BUDGET_INPUT_INVALID: ${name}`);
  }
}

function rootSlug(ownerId: string, rootKey: string): string {
  return `abr_${createHash("sha256").update(ownerId).update("\0").update(rootKey).digest("hex")}`;
}

function receipt(row: BudgetRow): AgentBudgetReceipt {
  const maxRequests = Number(row.max_requests);
  const maxTokens = Number(row.max_tokens);
  const maxConcurrent = Number(row.max_concurrent);
  const maxRuntimeMs = Number(row.max_runtime_ms);
  const requestsUsed = Number(row.requests_used);
  const spent = BigInt(String(row.tokens_spent));
  const reserved = BigInt(String(row.tokens_reserved));
  const elapsedMs = Number(row.elapsed_ms);
  const state = String(row.status);
  const status = state === "cancelled"
    ? "cancelled"
    : elapsedMs >= maxRuntimeMs ? "expired" : "active";
  const remaining = BigInt(maxTokens) - spent - reserved;
  return {
    id: String(row.slug), status,
    limits: { maxRequests, maxTokens, maxConcurrent, maxRuntimeMs,
      maxDepth: Number(row.max_depth), maxFanout: Number(row.max_fanout), maxLiveNodes: Number(row.max_live_nodes) },
    requestsUsed, requestsRemaining: Math.max(0, maxRequests - requestsUsed),
    tokensSpent: spent.toString(), tokensReserved: reserved.toString(),
    tokensRemaining: (remaining > 0n ? remaining : 0n).toString(),
    activeRequests: Number(row.active_requests), pricingStatus: "unpriced",
  };
}

// Only a committed continuation event on the root task starts a new shared runtime window.
const rootRuntimeAnchor = `COALESCE((
    SELECT e.created_at FROM agent_subtask_events e JOIN agent_subtasks s ON s.slug=e.task_id
    WHERE s.owner_id=b.owner_id AND s.root_budget_id=b.slug AND s.parent_task_slug IS NULL
      AND e.kind='resume' AND e.payload ? 'continuationParent'
    ORDER BY e.created_at DESC,e.id DESC LIMIT 1
  ),b.created_at)`;

const rootSelect = `SELECT b.*,
  (extract(epoch FROM (clock_timestamp() - ${rootRuntimeAnchor})) * 1000)::double precision AS elapsed_ms
  FROM agent_root_budgets b WHERE b.slug=$1 AND b.owner_id=$2`;

export class AgentBudgetStore {
  constructor(readonly pool: Pool) {}

  async ensure(ownerId: string, rootKey: string, limits: AgentBudgetLimits): Promise<AgentBudgetReceipt> {
    validateId(ownerId, "ownerId"); validateId(rootKey, "rootKey"); validateLimits(limits);
    const id = rootSlug(ownerId, rootKey);
    const inserted = await this.pool.query(`INSERT INTO agent_root_budgets
      (slug,owner_id,max_requests,max_tokens,max_concurrent,max_runtime_ms,max_depth,max_fanout,max_live_nodes)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(slug) DO NOTHING RETURNING id`,
    [id, ownerId, limits.maxRequests, limits.maxTokens, limits.maxConcurrent, limits.maxRuntimeMs,
      limits.maxDepth ?? 2, limits.maxFanout ?? 4, limits.maxLiveNodes ?? 12]);
    const found = await this.pool.query(rootSelect, [id, ownerId]);
    const row = found.rows[0] as BudgetRow | undefined;
    if (!row) throw new Error(inserted.rowCount ? "BUDGET_ROOT_CREATE_FAILED" : "BUDGET_ROOT_ID_COLLISION");
    if (Number(row.max_requests) !== limits.maxRequests || Number(row.max_tokens) !== limits.maxTokens
      || Number(row.max_concurrent) !== limits.maxConcurrent || Number(row.max_runtime_ms) !== limits.maxRuntimeMs
      || Number(row.max_depth) !== (limits.maxDepth ?? 2) || Number(row.max_fanout) !== (limits.maxFanout ?? 4)
      || Number(row.max_live_nodes) !== (limits.maxLiveNodes ?? 12)) {
      throw new Error("BUDGET_POLICY_CONFLICT");
    }
    return receipt(row);
  }

  async reserveForTask(lease: AgentSubtaskLease, logicalCallId: string, reservedTokens: number): Promise<AgentBudgetReservation> {
    if (!lease.rootBudgetId) throw new Error("SUBTASK_CONTEXT_REQUIRED");
    return this.reserve(lease.ownerId, lease.rootBudgetId, logicalCallId, reservedTokens, lease);
  }

  async reserve(ownerId: string, rootId: string, logicalCallId: string, reservedTokens: number, lease?: AgentSubtaskLease): Promise<AgentBudgetReservation> {
    validateId(ownerId, "ownerId"); validateId(rootId, "rootId"); validateId(logicalCallId, "logicalCallId");
    validateLogicalCallId(logicalCallId);
    validateTokenCount(reservedTokens, "reservedTokens");
    const token = randomUUID();
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const row = await this.lockRoot(db, ownerId, rootId);
      this.assertRowActive(row);
      // Registration, cancellation and authorization serialize on this same root row.
      if (lease) await assertTaskTreeActive(db, lease);
      const duplicate = await db.query("SELECT 1 FROM agent_budget_reservations WHERE root_id=$1 AND owner_id=$2 AND logical_call_id=$3",
        [row.id, ownerId, logicalCallId]);
      if (duplicate.rowCount) throw new Error("BUDGET_CALL_DUPLICATE: 同一次模型调用重复记账");
      if (Number(row.requests_used) >= Number(row.max_requests)) throw new Error(`BUDGET_REQUEST_LIMIT: 当前任务累计模型调用次数已达上限（${row.max_requests} 次）`);
      const allocated = BigInt(String(row.tokens_spent)) + BigInt(String(row.tokens_reserved)) + BigInt(reservedTokens);
      if (allocated > BigInt(String(row.max_tokens))) throw new Error(`BUDGET_TOKEN_LIMIT: 当前任务剩余可分配 token 预算不足以执行本次调用（上限 ${row.max_tokens}）`);
      if (Number(row.active_requests) >= Number(row.max_concurrent)) throw new Error(`BUDGET_CONCURRENCY_LIMIT: 并发模型调用已达上限（${row.max_concurrent} 个），请稍后重试`);
      await db.query(`INSERT INTO agent_budget_reservations(token,root_id,owner_id,logical_call_id,reserved_tokens)
        VALUES($1,$2,$3,$4,$5)`, [token, row.id, ownerId, logicalCallId, reservedTokens]);
      await db.query(`UPDATE agent_root_budgets SET requests_used=requests_used+1,
        tokens_reserved=tokens_reserved+$2,active_requests=active_requests+1,updated_at=clock_timestamp()
        WHERE id=$1`, [row.id, reservedTokens]);
      const updated = await db.query(rootSelect, [rootId, ownerId]);
      await db.query("COMMIT");
      return { token, logicalCallId, reservedTokens, receipt: receipt(updated.rows[0] as BudgetRow) };
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { db.release(); }
  }

  async finish(ownerId: string, rootId: string, logicalCallId: string, outcome: AgentBudgetFinish): Promise<AgentBudgetReceipt> {
    validateId(ownerId, "ownerId"); validateId(rootId, "rootId"); validateId(logicalCallId, "logicalCallId");
    validateLogicalCallId(logicalCallId);
    if (!outcome || !["settled", "uncertain", "released"].includes(outcome.status)) throw new Error("BUDGET_FINISH_INVALID");
    if (outcome.status === "settled") validateTokenCount(outcome.actualTokens, "actualTokens");
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const root = await this.lockRoot(db, ownerId, rootId);
      const result = await db.query(`SELECT * FROM agent_budget_reservations
        WHERE root_id=$1 AND owner_id=$2 AND logical_call_id=$3 FOR UPDATE`, [root.id, ownerId, logicalCallId]);
      const reservation = result.rows[0] as BudgetRow | undefined;
      if (!reservation) throw new Error("BUDGET_CALL_NOT_FOUND");
      const state = String(reservation.status);
      const sameOutcome = state === outcome.status
        && (outcome.status !== "settled" || Number(reservation.actual_tokens) === outcome.actualTokens);
      if (!sameOutcome && state !== "reserved") throw new Error("BUDGET_FINISH_CONFLICT");
      if (!sameOutcome) {
        const reserved = String(reservation.reserved_tokens);
        if (outcome.status === "settled") {
          await db.query(`UPDATE agent_root_budgets SET tokens_reserved=tokens_reserved-$2,
            tokens_spent=tokens_spent+$3,active_requests=active_requests-1,updated_at=clock_timestamp() WHERE id=$1`,
          [root.id, reserved, outcome.actualTokens]);
          await db.query(`UPDATE agent_budget_reservations SET status='settled',actual_tokens=$2,finished_at=clock_timestamp()
            WHERE id=$1`, [reservation.id, outcome.actualTokens]);
        } else if (outcome.status === "uncertain") {
          await db.query(`UPDATE agent_root_budgets SET active_requests=active_requests-1,updated_at=clock_timestamp() WHERE id=$1`, [root.id]);
          await db.query(`UPDATE agent_budget_reservations SET status='uncertain',finished_at=clock_timestamp() WHERE id=$1`, [reservation.id]);
        } else {
          await db.query(`UPDATE agent_root_budgets SET requests_used=requests_used-1,tokens_reserved=tokens_reserved-$2,
            active_requests=active_requests-1,updated_at=clock_timestamp() WHERE id=$1`, [root.id, reserved]);
          await db.query(`UPDATE agent_budget_reservations SET status='released',finished_at=clock_timestamp() WHERE id=$1`, [reservation.id]);
        }
      }
      const updated = await db.query(rootSelect, [rootId, ownerId]);
      await db.query("COMMIT");
      return receipt(updated.rows[0] as BudgetRow);
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { db.release(); }
  }

  async assertActive(ownerId: string, rootId: string): Promise<void> {
    validateId(ownerId, "ownerId"); validateId(rootId, "rootId");
    const result = await this.pool.query(rootSelect, [rootId, ownerId]);
    if (!result.rows[0]) throw new Error("BUDGET_ROOT_NOT_FOUND");
    this.assertRowActive(result.rows[0] as BudgetRow);
  }

  async cancel(ownerId: string, rootId: string): Promise<AgentBudgetReceipt> {
    validateId(ownerId, "ownerId"); validateId(rootId, "rootId");
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const row = await this.lockRoot(db, ownerId, rootId);
      if (row.status !== "cancelled") {
        await db.query("UPDATE agent_root_budgets SET status='cancelled',updated_at=clock_timestamp() WHERE id=$1", [row.id]);
      }
      const updated = await db.query(rootSelect, [rootId, ownerId]);
      await db.query("COMMIT");
      return receipt(updated.rows[0] as BudgetRow);
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { db.release(); }
  }

  async read(ownerId: string, rootId: string): Promise<AgentBudgetReceipt> {
    validateId(ownerId, "ownerId"); validateId(rootId, "rootId");
    const result = await this.pool.query(rootSelect, [rootId, ownerId]);
    if (!result.rows[0]) throw new Error("BUDGET_ROOT_NOT_FOUND");
    return receipt(result.rows[0] as BudgetRow);
  }

  private async lockRoot(db: PoolClient, ownerId: string, rootId: string): Promise<BudgetRow> {
    const result = await db.query("SELECT * FROM agent_root_budgets WHERE slug=$1 AND owner_id=$2 FOR UPDATE", [rootId, ownerId]);
    if (!result.rows[0]) throw new Error("BUDGET_ROOT_NOT_FOUND");
    // Evaluate the deadline only after FOR UPDATE has acquired the row lock. A lock waiter
    // must not reuse an elapsed time calculated before another transaction held that lock.
    const elapsed = await db.query(`SELECT
      (extract(epoch FROM (clock_timestamp() - ${rootRuntimeAnchor})) * 1000)::double precision AS elapsed_ms
      FROM agent_root_budgets b WHERE b.id=$1`, [result.rows[0].id]);
    return { ...result.rows[0], elapsed_ms: elapsed.rows[0].elapsed_ms } as BudgetRow;
  }

  private assertRowActive(row: BudgetRow): void {
    if (row.status === "cancelled") throw new Error("BUDGET_CANCELLED: 任务已被停止，预算随之取消");
    if (Number(row.elapsed_ms) >= Number(row.max_runtime_ms)) throw new Error(`BUDGET_EXPIRED: 当前任务已超过 ${Math.round(Number(row.max_runtime_ms) / 60000)} 分钟运行时限，请继续任务以重新计时`);
  }
}
