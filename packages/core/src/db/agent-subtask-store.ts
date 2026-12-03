import { assertBookExecutionWritable } from "./book-execution-transfer.js";
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { DelegatedTaskSpecSchema, DelegatedTaskResultSchema, DelegationParentSchema, type DelegationParent, type DelegatedTaskSpec, type DelegatedTaskStatus, type DelegatedTaskResult } from "../agent/delegation/contracts.js";
import { ContextPacketSchema, type ContextPacket } from "../agent/delegation/memory-contracts.js";

export interface AgentSubtask {
  id: string; ownerId: string; spec: DelegatedTaskSpec; status: DelegatedTaskStatus; attempt: number;
  epoch: number; worker: string | null; cancelRequested: boolean; result: DelegatedTaskResult | null;
  deliveryStage: "pending" | "received" | "validated" | "consumed" | "rejected";
  consumerRef: string | null;
  contextPacket?: ContextPacket;
  rootBudgetId?: string;
  parentTaskId?: string;
  rootTaskId?: string;
  depth?: number;
}
export interface AgentSubtaskLease extends AgentSubtask { worker: string }
const columns = "*,slug AS task_id";
function fromRow(row: Record<string, unknown>): AgentSubtask {
  return { id: String(row.task_id), ownerId: String(row.owner_id), spec: row.spec as DelegatedTaskSpec,
    status: row.status as DelegatedTaskStatus, attempt: Number(row.attempt), epoch: Number(row.lease_epoch),
    worker: row.lease_owner as string | null, cancelRequested: Boolean(row.cancel_requested), result: row.result as DelegatedTaskResult | null,
    deliveryStage: row.delivery_stage as AgentSubtask["deliveryStage"], consumerRef: row.consumer_ref as string | null,
    ...(row.context_packet ? { contextPacket: row.context_packet as ContextPacket } : {}),
    ...(row.root_budget_id ? { rootBudgetId: String(row.root_budget_id) } : {}),
    ...(row.parent_task_slug ? { parentTaskId: String(row.parent_task_slug) } : {}),
    rootTaskId: String(row.root_task_slug ?? row.task_id), depth: Number(row.depth ?? 0) };
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("SUBTASK_INPUT_NOT_JSON");
  return encoded;
}
export const subtaskDigest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
export const delegationContinuationRef = (taskId: string, parent: DelegationParent) =>
  `continuation-${subtaskDigest({ taskId, parent: DelegationParentSchema.parse(parent) })}`;
export interface SubtaskResumeAuthorization {
  continuationParent?: DelegationParent;
  parentLease?: AgentSubtaskLease;
  wake?: { callId: string; message: string };
}
const inactive = () => new Error("SUBTASK_INACTIVE: 子任务租约已失效或任务已停止");

/** Called under the root budget lock for registration/reservation; no descendant outlives its grant. */
export async function assertTaskTreeActive(db: Pool | PoolClient, lease: AgentSubtaskLease): Promise<void> {
  if (lease.spec.context.bookId) await assertBookExecutionWritable(lease.spec.context.bookId, false, db);
  const found = await db.query(`WITH RECURSIVE ancestors AS (
    SELECT * FROM agent_subtasks WHERE slug=$1 AND owner_id=$2
    UNION ALL SELECT p.* FROM agent_subtasks p JOIN ancestors c ON p.slug=c.parent_task_slug AND p.owner_id=c.owner_id
  ) SELECT slug,lease_owner,lease_epoch,attempt,root_budget_id,
    status='running' AND NOT cancel_requested AND lease_expires_at>clock_timestamp() AS active FROM ancestors`, [lease.id, lease.ownerId]);
  const own = found.rows.find(row => row.slug === lease.id);
  if (!own || own.lease_owner !== lease.worker || Number(own.lease_epoch) !== lease.epoch || Number(own.attempt) !== lease.attempt
    || found.rows.some(row => !row.active || row.root_budget_id !== (lease.rootBudgetId ?? null))) throw inactive();
}

export function delegatedChildId(parent: Pick<AgentSubtaskLease, "id" | "attempt">, callId: string): string {
  return `subtask-${subtaskDigest([parent.id, parent.attempt, callId])}`;
}

export class AgentSubtaskStore {
  constructor(readonly pool: Pool) {}

  async create(ownerId: string, raw: DelegatedTaskSpec, contextPacket?: ContextPacket): Promise<AgentSubtask> {
    if (raw.parent.kind === "subtask") throw new Error("SUBTASK_PARENT_LEASE_REQUIRED");
    if (!contextPacket) return this.insert(this.pool, ownerId, raw);
    // Observing a durable receipt does not spend or reactivate an expired/cancelled root grant.
    const replay = await this.pool.query("SELECT 1 FROM agent_subtasks WHERE slug=$1 AND owner_id=$2", [raw.taskId, ownerId]);
    if (replay.rowCount) return this.insert(this.pool, ownerId, raw, contextPacket);
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const policy = await this.lockBudget(db, ownerId, contextPacket.budgetGrantId);
      const found = await db.query("SELECT 1 FROM agent_subtasks WHERE slug=$1 AND owner_id=$2", [raw.taskId, ownerId]);
      if (!found.rowCount) {
        const live = await db.query("SELECT count(*)::int AS count FROM agent_subtasks WHERE owner_id=$1 AND root_budget_id=$2 AND status IN ('queued','running','uncertain')", [ownerId, contextPacket.budgetGrantId]);
        if (live.rows[0].count >= Number(policy.max_live_nodes)) throw new Error("SUBTASK_LIVE_LIMIT");
      }
      const task = await this.insert(db, ownerId, raw, contextPacket);
      await db.query("COMMIT"); return task;
    } catch (error) { await db.query("ROLLBACK"); throw error; }
    finally { db.release(); }
  }

  private async lockBudget(db: PoolClient, ownerId: string, rootId: string, continuationTaskId?: string) {
    const budget = await db.query("SELECT * FROM agent_root_budgets WHERE slug=$1 AND owner_id=$2 FOR UPDATE", [rootId, ownerId]);
    if (!budget.rows[0] || budget.rows[0].status !== "active") throw new Error("BUDGET_CANCELLED");
    // A child wake cannot bypass the shared root deadline.
    const rootTask = continuationTaskId ? await db.query(`SELECT 1 FROM agent_subtasks
      WHERE slug=$1 AND owner_id=$2 AND root_budget_id=$3 AND parent_task_slug IS NULL`, [continuationTaskId, ownerId, rootId]) : undefined;
    if (!rootTask?.rowCount) {
      const deadline = await db.query(`SELECT clock_timestamp()<COALESCE((
        SELECT e.created_at FROM agent_subtask_events e JOIN agent_subtasks s ON s.slug=e.task_id
        WHERE s.owner_id=b.owner_id AND s.root_budget_id=b.slug AND s.parent_task_slug IS NULL
          AND e.kind='resume' AND e.payload ? 'continuationParent'
        ORDER BY e.created_at DESC,e.id DESC LIMIT 1
      ),b.created_at)+b.max_runtime_ms*interval '1 millisecond' AS active
        FROM agent_root_budgets b WHERE b.slug=$1 AND b.owner_id=$2`, [rootId, ownerId]);
      if (!deadline.rows[0].active) throw new Error("BUDGET_EXPIRED");
    }
    return budget.rows[0];
  }

  private async insert(db: Pool | PoolClient, ownerId: string, raw: DelegatedTaskSpec, contextPacket?: ContextPacket,
    parent?: AgentSubtaskLease): Promise<AgentSubtask> {
    const spec = DelegatedTaskSpecSchema.parse(raw);
    if (spec.context.bookId) await assertBookExecutionWritable(spec.context.bookId, true, db);
    if (spec.context.ownerId !== ownerId) throw new Error("SUBTASK_OWNER_MISMATCH");
    if (contextPacket) {
      const { packetDigest, ...body } = ContextPacketSchema.parse(contextPacket);
      if (packetDigest !== subtaskDigest(body) || body.taskId !== spec.taskId || body.inputDigest !== spec.inputDigest
        || subtaskDigest(body.scope) !== subtaskDigest(spec.context) || body.modelBindingId !== spec.modelBindingId
        || body.rules !== spec.systemPrompt || body.objective !== spec.instruction || body.outputContract !== spec.outputContract
        || body.protectedInput.digest !== subtaskDigest(body.protectedInput.content)
        || body.scopeGrantId !== `scope-${subtaskDigest({ taskId: spec.taskId, scope: spec.context, modelBindingId: spec.modelBindingId })}`) {
        throw new Error("SUBTASK_CONTEXT_CONFLICT");
      }
    }
    const parentKey = subtaskDigest(spec.parent);
    const inserted = await db.query(`INSERT INTO agent_subtasks(slug,owner_id,parent_key,purpose,input_digest,spec,context_packet,root_budget_id,parent_task_slug,root_task_slug,depth)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING ${columns}`,
    [spec.taskId, ownerId, parentKey, spec.purpose, spec.inputDigest, spec, contextPacket ?? null, contextPacket?.budgetGrantId ?? null,
      parent?.id ?? null, parent?.rootTaskId ?? spec.taskId, parent ? (parent.depth ?? 0) + 1 : 0]);
    if (inserted.rows[0]) return fromRow(inserted.rows[0]);
    const existing = await db.query(`SELECT ${columns} FROM agent_subtasks WHERE owner_id=$1 AND
      (slug=$2 OR (parent_key=$3 AND purpose=$4 AND input_digest=$5))`, [ownerId, spec.taskId, parentKey, spec.purpose, spec.inputDigest]);
    const row = existing.rows[0];
    if (!row || subtaskDigest(row.spec) !== subtaskDigest(spec)) throw new Error("IDEMPOTENCY_CONFLICT: 子任务身份不能替换输入");
    // Legacy completed receipts remain recoverable; queued legacy tasks cannot be silently rebound.
    if (contextPacket && row.context_packet && subtaskDigest(row.context_packet) !== subtaskDigest(contextPacket)) throw new Error("SUBTASK_CONTEXT_CONFLICT");
    if (contextPacket && !row.context_packet && row.status === "queued") throw new Error("SUBTASK_LEGACY_CONTEXT_UNBOUND");
    return fromRow(row);
  }

  async createChild(parent: AgentSubtaskLease, callId: string, spec: DelegatedTaskSpec, packet: ContextPacket): Promise<AgentSubtask> {
    if (!callId || callId.length > 512 || !parent.rootBudgetId || !parent.contextPacket) throw new Error("SUBTASK_CONTEXT_REQUIRED");
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const policy = await this.lockBudget(db, parent.ownerId, parent.rootBudgetId);
      await assertTaskTreeActive(db, parent);
      const persisted = await db.query(`SELECT ${columns} FROM agent_subtasks WHERE slug=$1 AND owner_id=$2 FOR UPDATE`, [parent.id, parent.ownerId]);
      const ancestor = fromRow(persisted.rows[0]) as AgentSubtaskLease;
      const grant = ancestor.contextPacket!;
      if (subtaskDigest(grant) !== subtaskDigest(parent.contextPacket)) throw new Error("SUBTASK_CONTEXT_CONFLICT");
      const scope = spec.context; const original = grant.scope;
      const { id: _id, allowedToolNames: _tools, chapterRange: _range, evidence: _evidence, ...identity } = scope;
      const { id: _parentId, allowedToolNames: _parentTools, chapterRange: _parentRange, evidence: _parentEvidence, ...originalIdentity } = original;
      if (original.audience.kind !== "author" || spec.parent.kind !== "subtask" || spec.parent.taskId !== parent.id || spec.parent.attempt !== parent.attempt
        || spec.parent.callId !== callId || spec.taskId !== delegatedChildId(parent, callId)
        || subtaskDigest(identity) !== subtaskDigest(originalIdentity)
        || scope.allowedToolNames.some(name => !original.allowedToolNames.includes(name))
        || original.chapterRange && (!scope.chapterRange || scope.chapterRange.start < original.chapterRange.start || scope.chapterRange.end > original.chapterRange.end)
        || scope.evidence.some(item => !original.evidence.some(ref => subtaskDigest(ref) === subtaskDigest(item)))
        || original.evidence.some(item => item.required && !scope.evidence.some(ref => subtaskDigest(ref) === subtaskDigest(item)))
        || spec.modelBindingId !== grant.modelBindingId || packet.budgetGrantId !== grant.budgetGrantId || packet.rootTaskKey !== grant.rootTaskKey
        || subtaskDigest(packet.memory ?? null) !== subtaskDigest(grant.memory ?? null) || packet.memoryLifecycle !== grant.memoryLifecycle
        || packet.protectedInput.content !== grant.protectedInput.content
        || !(spec.systemPrompt === grant.rules || spec.systemPrompt.startsWith(`${grant.rules}\n\n`))) throw new Error("SUBTASK_CHILD_SCOPE_MISMATCH");
      const existing = await db.query("SELECT slug FROM agent_subtasks WHERE slug=$1 AND owner_id=$2", [spec.taskId, parent.ownerId]);
      if (!existing.rowCount) {
        if ((ancestor.depth ?? 0) + 1 > Number(policy.max_depth)) throw new Error("SUBTASK_DEPTH_LIMIT");
        const count = await db.query(`SELECT count(*) FILTER (WHERE parent_task_slug=$2)::int AS fanout,
          count(*) FILTER (WHERE status IN ('queued','running','uncertain'))::int AS live
          FROM agent_subtasks WHERE owner_id=$1 AND root_budget_id=$3`, [parent.ownerId, parent.id, parent.rootBudgetId]);
        if (count.rows[0].fanout >= Number(policy.max_fanout)) throw new Error("SUBTASK_FANOUT_LIMIT");
        if (count.rows[0].live >= Number(policy.max_live_nodes)) throw new Error("SUBTASK_LIVE_LIMIT");
      }
      const child = await this.insert(db, parent.ownerId, spec, packet, ancestor);
      if (!existing.rowCount) await this.insertEvent(db, parent, `dispatch:${callId}`, "subtask_dispatch",
        { taskId: child.id, inputDigest: spec.inputDigest, callId, packetDigest: packet.packetDigest });
      await db.query("COMMIT"); return child;
    } catch (error) { await db.query("ROLLBACK"); throw error; }
    finally { db.release(); }
  }

  async assertContext(lease: AgentSubtaskLease, packet: ContextPacket): Promise<void> {
    await this.assertActive(lease);
    const found = await this.pool.query(`SELECT 1 FROM agent_subtasks WHERE slug=$1 AND owner_id=$2
      AND context_packet=$3::jsonb AND root_budget_id=$4`, [lease.id, lease.ownerId, packet, packet.budgetGrantId]);
    if (!found.rowCount) throw new Error("SUBTASK_CONTEXT_CONFLICT");
  }

  async read(ownerId: string, taskId: string): Promise<AgentSubtask> {
    const result = await this.pool.query(`SELECT ${columns} FROM agent_subtasks WHERE slug=$1 AND owner_id=$2`, [taskId, ownerId]);
    if (!result.rows[0]) throw new Error("NOT_FOUND: 子任务不存在");
    return fromRow(result.rows[0]);
  }

  async claim(ownerId: string, taskId: string, worker: string): Promise<AgentSubtaskLease | null> {
    const task = await this.read(ownerId,taskId);
    if (task.spec.context.bookId) await assertBookExecutionWritable(task.spec.context.bookId, true, this.pool);
    const result = await this.pool.query(`UPDATE agent_subtasks SET status='running',lease_owner=$3,lease_epoch=lease_epoch+1,
      lease_expires_at=now()+interval '60 seconds',updated_at=now()
      WHERE slug=$1 AND owner_id=$2 AND status='queued' AND NOT cancel_requested RETURNING ${columns}`, [taskId, ownerId, worker]);
    return result.rows[0] ? fromRow(result.rows[0]) as AgentSubtaskLease : null;
  }

  async assertActive(lease: AgentSubtaskLease): Promise<void> {
    await assertTaskTreeActive(this.pool, lease);
  }

  /** Immutable baseline prevents counting this epoch twice when only its native receipt survives. */
  async resumeBaseline(task: AgentSubtask): Promise<DelegatedTaskResult> {
    const found = await this.pool.query(`SELECT payload->'previousResult' AS result FROM agent_subtask_events
      WHERE task_id=$1 AND attempt=$2 AND event_key=$3
        AND EXISTS (SELECT 1 FROM agent_subtasks WHERE slug=$1 AND owner_id=$4)`,
    [task.id, task.attempt, `resume:${task.epoch}`, task.ownerId]);
    if (!found.rows[0]) throw new Error("SUBTASK_RESUME_BASELINE_MISSING");
    const result = DelegatedTaskResultSchema.parse(found.rows[0].result);
    return { ...result, value: result.value };
  }

  async readContinuation(ownerId: string, taskId: string, ref: string): Promise<{ parent: DelegationParent; epoch: number } | null> {
    const found = await this.pool.query(`SELECT e.payload FROM agent_subtask_events e JOIN agent_subtasks s ON s.slug=e.task_id
      WHERE s.owner_id=$1 AND s.slug=$2 AND e.attempt=s.attempt AND e.kind='resume' AND e.payload->>'continuationRef'=$3`, [ownerId, taskId, ref]);
    const payload = found.rows[0]?.payload;
    return payload ? { parent: DelegationParentSchema.parse(payload.continuationParent), epoch: Number(payload.executionEpoch) } : null;
  }

  async listContinuations(ownerId: string, taskId: string): Promise<{ ref: string; parent: DelegationParent; epoch: number; attempt: number }[]> {
    const found = await this.pool.query(`SELECT e.payload,e.attempt FROM agent_subtask_events e JOIN agent_subtasks s ON s.slug=e.task_id
      WHERE s.owner_id=$1 AND s.slug=$2 AND e.kind='resume' AND e.payload ? 'continuationParent' ORDER BY e.sequence`, [ownerId, taskId]);
    return found.rows.map(({ payload, attempt }) => ({ ref: String(payload.continuationRef),
      parent: DelegationParentSchema.parse(payload.continuationParent), epoch: Number(payload.executionEpoch), attempt: Number(attempt) }));
  }

  /** A new host command grants a new epoch without changing the original task or root budget. */
  async claimResume(task: AgentSubtask, checkpointRef: string, worker: string, authorization: SubtaskResumeAuthorization = {}): Promise<AgentSubtaskLease & { resumeClaimed: boolean }> {
    const parent = authorization.continuationParent && DelegationParentSchema.parse(authorization.continuationParent);
    const wake = authorization.wake;
    const ancestor = authorization.parentLease;
    if (!task.contextPacket || !task.rootBudgetId || Boolean(task.parentTaskId) !== Boolean(ancestor)
      || Boolean(ancestor) !== Boolean(wake)) throw new Error("SUBTASK_RESUME_SCOPE_UNSUPPORTED");
    if (parent && (!(parent.kind === 'book-chat' || parent.kind === 'general') || parent.kind !== task.spec.parent.kind
      || !(task.spec.parent.kind === 'book-chat' || task.spec.parent.kind === 'general')
      || parent.sessionId !== task.spec.parent.sessionId || subtaskDigest(parent) === subtaskDigest(task.spec.parent))) throw new Error("SUBTASK_CONTINUATION_SCOPE_MISMATCH");
    if (ancestor && (parent || task.ownerId !== ancestor.ownerId || task.parentTaskId !== ancestor.id
      || task.rootBudgetId !== ancestor.rootBudgetId || task.spec.parent.kind !== 'subtask'
      || task.spec.parent.attempt !== ancestor.attempt || !wake?.callId || !wake.message.trim())) throw new Error("SUBTASK_CHILD_SCOPE_MISMATCH");
    const ref = parent ? delegationContinuationRef(task.id, parent) : wake && ancestor
      ? `wake-${subtaskDigest({ taskId: task.id, parentId: ancestor.id, attempt: ancestor.attempt, callId: wake.callId })}` : undefined;
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const continuationTaskId = parent && !ancestor && !task.parentTaskId ? task.id : undefined;
      const policy = await this.lockBudget(db, task.ownerId, task.rootBudgetId, continuationTaskId);
      if (ancestor) await assertTaskTreeActive(db, ancestor);
      const rows = await db.query(`SELECT ${columns} FROM agent_subtasks WHERE slug=$1 AND owner_id=$2 FOR UPDATE`, [task.id, task.ownerId]);
      const current = rows.rows[0] && fromRow(rows.rows[0]);
      if (current && ref) {
        const replay = await db.query(`SELECT payload FROM agent_subtask_events WHERE task_id=$1 AND attempt=$2
          AND kind='resume' AND payload->>'continuationRef'=$3`, [task.id, task.attempt, ref]);
        if (replay.rows[0]) {
          const saved = replay.rows[0].payload;
          if (saved.executionEpoch !== current.epoch || subtaskDigest(saved.wake ?? null) !== subtaskDigest(wake ?? null)
            || subtaskDigest(current.spec) !== subtaskDigest(task.spec)) throw new Error("SUBTASK_CONTINUATION_STALE");
          await db.query("COMMIT"); return { ...current, worker: current.worker ?? worker, resumeClaimed: false };
        }
      }
      if (parent?.kind === "book-chat") {
        const usedMessage = await db.query(`SELECT 1 FROM agent_subtask_events WHERE task_id=$1
          AND kind='resume' AND payload#>>'{continuationParent,messageId}'=$2 LIMIT 1`, [task.id, parent.messageId]);
        if (task.spec.parent.kind !== "book-chat" || task.spec.parent.messageId === parent.messageId || usedMessage.rowCount) {
          throw new Error("SUBTASK_CONTINUATION_NEW_MESSAGE_REQUIRED");
        }
      }
      if (!current || current.epoch !== task.epoch || current.attempt !== task.attempt || current.cancelRequested
        || !["partial", "failed", "needs_input", "uncertain", ...(wake ? ["completed"] : [])].includes(current.status)
        || !current.result || current.result.nativeSessionRef !== checkpointRef
        || subtaskDigest(current.spec) !== subtaskDigest(task.spec)
        || subtaskDigest(current.contextPacket) !== subtaskDigest(task.contextPacket)) throw new Error("SUBTASK_RESUME_CONFLICT");
      const checkpoint = await db.query(`SELECT c.reference,c.input_digest,c.packet_digest,c.model_binding_id
        FROM agent_memory_session_checkpoints c JOIN agent_memory_session_bindings b ON b.id=c.binding_id
        WHERE c.owner_id=$1 AND c.task_id=$2 AND c.attempt=$3 AND b.lease_epoch=$4
        ORDER BY c.created_at DESC,c.reference DESC LIMIT 1`, [task.ownerId, task.id, task.attempt, task.epoch]);
      const saved = checkpoint.rows[0];
      if (!saved || saved.reference !== checkpointRef || saved.input_digest !== task.spec.inputDigest
        || saved.packet_digest !== task.contextPacket.packetDigest || saved.model_binding_id !== task.spec.modelBindingId) {
        throw new Error("SUBTASK_RESUME_CHECKPOINT_MISMATCH");
      }
      const children = await db.query(`SELECT 1 FROM agent_subtasks WHERE owner_id=$1 AND parent_task_slug=$2
        AND status IN ('queued','running','uncertain') LIMIT 1`, [task.ownerId, task.id]);
      if (children.rowCount) throw new Error("SUBTASK_CHILDREN_UNFINISHED");
      const unknown = await db.query(`SELECT 1 FROM agent_subtask_events WHERE task_id=$1 AND attempt=$2
        AND kind='tool' AND payload->>'status'<>'completed' AND NOT (payload @> '{"replaySafeRead":true,"status":"prepared"}')
        AND NOT ($3::boolean AND event_key LIKE 'tool:memory:%' AND payload->>'status'='prepared'
          AND COALESCE(payload->>'name','') IN ('native_memory_status','native_memory_prepare','native_memory_search','native_memory_sources','native_memory_read','native_memory_retain'))
        LIMIT 1`, [task.id, task.attempt, current.contextPacket?.memoryLifecycle === 1]);
      if (unknown.rowCount) throw new Error("TOOL_RESULT_UNCERTAIN");
      const unsettled = await db.query(`SELECT 1 FROM agent_budget_reservations r JOIN agent_root_budgets b ON b.id=r.root_id
        WHERE b.slug=$1 AND r.owner_id=$2 AND r.status IN ('reserved','uncertain') LIMIT 1`, [task.rootBudgetId, task.ownerId]);
      if (unsettled.rowCount) throw new Error("SUBTASK_RESUME_ACCOUNTING_UNSETTLED");
      const live = await db.query(`SELECT count(*)::int AS count FROM agent_subtasks WHERE owner_id=$1 AND root_budget_id=$2
        AND slug<>$3 AND status IN ('queued','running','uncertain')`, [task.ownerId, task.rootBudgetId, task.id]);
      if (live.rows[0].count >= Number(policy.max_live_nodes)) throw new Error("SUBTASK_LIVE_LIMIT");
      const updated = await db.query(`UPDATE agent_subtasks SET status='running',lease_owner=$3,lease_epoch=lease_epoch+1,
        lease_expires_at=clock_timestamp()+interval '60 seconds',delivery_stage='pending',consumer_ref=NULL,updated_at=clock_timestamp()
        WHERE slug=$1 AND owner_id=$2 RETURNING ${columns}`, [task.id, task.ownerId, worker]);
      const lease = fromRow(updated.rows[0]) as AgentSubtaskLease;
      await this.insertEvent(db, lease, `resume:${lease.epoch}`, "resume", { checkpointRef, previousEpoch: task.epoch, previousResult: current.result,
        executionEpoch: lease.epoch, ...(ref ? { continuationRef: ref } : {}), ...(parent ? { continuationParent: parent } : {}), ...(wake ? { wake } : {}) });
      if (ancestor && wake) await this.insertEvent(db, ancestor, `dispatch:${wake.callId}`, "subtask_dispatch",
        { taskId: task.id, inputDigest: task.spec.inputDigest, callId: wake.callId, packetDigest: task.contextPacket.packetDigest, executionEpoch: lease.epoch });
      await db.query("COMMIT"); return { ...lease, resumeClaimed: true };
    } catch (error) { await db.query("ROLLBACK"); throw error; }
    finally { db.release(); }
  }

  async heartbeat(lease: AgentSubtaskLease): Promise<void> {
    const result = await this.pool.query(`UPDATE agent_subtasks SET lease_expires_at=now()+interval '60 seconds',updated_at=now()
      WHERE slug=$1 AND owner_id=$2 AND lease_owner=$3 AND lease_epoch=$4 AND status='running' AND NOT cancel_requested AND lease_expires_at>now()`,
    [lease.id, lease.ownerId, lease.worker, lease.epoch]);
    if (!result.rowCount) throw inactive();
  }

  private async locked<T>(lease: AgentSubtaskLease, action: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      if (lease.rootBudgetId) await db.query("SELECT 1 FROM agent_root_budgets WHERE slug=$1 AND owner_id=$2 FOR UPDATE", [lease.rootBudgetId, lease.ownerId]);
      await assertTaskTreeActive(db, lease);
      const active = await db.query(`SELECT 1 FROM agent_subtasks WHERE slug=$1 AND owner_id=$2 AND lease_owner=$3 AND lease_epoch=$4
        AND status='running' AND NOT cancel_requested AND lease_expires_at>now() FOR UPDATE`, [lease.id, lease.ownerId, lease.worker, lease.epoch]);
      if (!active.rowCount) throw inactive();
      const result = await action(db); await db.query("COMMIT"); return result;
    } catch (error) { await db.query("ROLLBACK"); throw error; }
    finally { db.release(); }
  }

  private async insertEvent(db: PoolClient, lease: AgentSubtaskLease, key: string, kind: string, payload: unknown) {
    const row = await db.query("UPDATE agent_subtasks SET event_sequence=event_sequence+1 WHERE slug=$1 RETURNING event_sequence", [lease.id]);
    await db.query(`INSERT INTO agent_subtask_events(task_id,attempt,sequence,event_key,kind,payload) VALUES($1,$2,$3,$4,$5,$6)`,
      [lease.id, lease.attempt, row.rows[0].event_sequence, key, kind, JSON.stringify(payload)]);
  }

  async event(lease: AgentSubtaskLease, key: string, kind: string, payload: unknown): Promise<void> {
    await this.locked(lease, async db => {
      const exists = await db.query("SELECT 1 FROM agent_subtask_events WHERE task_id=$1 AND attempt=$2 AND event_key=$3", [lease.id, lease.attempt, key]);
      if (!exists.rowCount) await this.insertEvent(db, lease, key, kind, payload);
    });
  }

  async prepareTool(lease: AgentSubtaskLease, callId: string, name: string, args: unknown, replaySafeRead = false): Promise<{ status: "prepared" } | { status: "completed"; result: unknown }> {
    return this.locked(lease, async db => {
      const key = `tool:${callId}`; const digest = subtaskDigest({ name, args });
      const found = await db.query("SELECT payload FROM agent_subtask_events WHERE task_id=$1 AND attempt=$2 AND event_key=$3", [lease.id, lease.attempt, key]);
      if (found.rows[0]) {
        const previous = found.rows[0].payload;
        if (previous.digest !== digest) throw new Error("IDEMPOTENCY_CONFLICT: 工具调用参数改变");
        if (previous.status === "prepared" && previous.replaySafeRead && replaySafeRead) return { status: "prepared" };
        if (previous.status !== "completed") throw new Error("TOOL_RESULT_UNCERTAIN: 工具调用已发送，不能重复执行");
        return { status: "completed", result: previous.result };
      }
      await this.insertEvent(db, lease, key, "tool", { name, digest, status: "prepared", ...(replaySafeRead ? { replaySafeRead } : {}) });
      return { status: "prepared" };
    });
  }

  async finishTool(lease: AgentSubtaskLease, callId: string, result: unknown): Promise<void> {
    await this.locked(lease, async db => {
      const updated = await db.query(`UPDATE agent_subtask_events SET payload=payload||$4::jsonb
        WHERE task_id=$1 AND attempt=$2 AND event_key=$3 AND payload->>'status'='prepared'`,
        [lease.id, lease.attempt, `tool:${callId}`, JSON.stringify({ status: "completed", result })]);
      if (!updated.rowCount) throw new Error("TOOL_RECEIPT_CONFLICT");
    });
  }

  async recordChildReceipt(lease: AgentSubtaskLease, callId: string, childId: string, receiptDigest: string): Promise<void> {
    await this.locked(lease, async db => {
      const saved = await db.query(`UPDATE agent_subtask_events SET payload=payload||jsonb_build_object('receiptDigest',$4::text)
        WHERE task_id=$1 AND attempt=$2 AND event_key=$3 AND payload->>'taskId'=$5
          AND (NOT payload ? 'receiptDigest' OR payload->>'receiptDigest'=$4)`,
      [lease.id, lease.attempt, `dispatch:${callId}`, receiptDigest, childId]);
      if (!saved.rowCount) throw new Error("SUBTASK_CHILD_RECEIPT_CONFLICT");
    });
  }

  /** A native receipt is consumed only once the parent checkpoint contains the host-issued digest. */
  async reconcileNativeConsumption(): Promise<number> {
    const updated = await this.pool.query(`WITH RECURSIVE entries AS (
      SELECT cp.reference,cp.owner_id,cp.task_id,cp.attempt,cp.input_digest,cp.packet_digest,cp.leaf_id,NULLIF(btrim(line),'')::jsonb AS entry
      FROM agent_memory_session_checkpoints cp,LATERAL regexp_split_to_table(trim(cp.content), E'\\n') line
      WHERE EXISTS (SELECT 1 FROM agent_subtasks child WHERE child.parent_task_slug=cp.task_id
        AND child.owner_id=cp.owner_id AND child.status='completed' AND child.delivery_stage='validated')
    ), active_entries AS (
      SELECT * FROM entries WHERE entry->>'id'=leaf_id
      UNION ALL SELECT p.* FROM entries p JOIN active_entries c
        ON p.reference=c.reference AND p.entry->>'id'=c.entry->>'parentId'
    ) UPDATE agent_subtasks c SET delivery_stage='consumed',
      consumer_ref='subtask:'||c.parent_task_slug||':'||COALESCE((SELECT e.payload#>>'{wake,callId}' FROM agent_subtask_events e WHERE e.task_id=c.slug AND e.attempt=c.attempt AND e.event_key='resume:'||c.lease_epoch::text),c.spec#>>'{parent,callId}'),updated_at=clock_timestamp()
      WHERE c.status='completed' AND c.delivery_stage='validated' AND NOT c.cancel_requested AND c.parent_task_slug IS NOT NULL
        AND EXISTS (SELECT 1 FROM agent_subtasks p
          JOIN active_entries cp ON cp.task_id=p.slug AND cp.owner_id=p.owner_id
          JOIN agent_subtask_events e ON e.task_id=p.slug AND e.attempt=cp.attempt
            AND e.event_key='dispatch:'||(cp.entry#>>'{data,callId}')
          WHERE p.slug=c.parent_task_slug AND p.owner_id=c.owner_id AND NOT p.cancel_requested AND p.status<>'cancelled'
            AND cp.input_digest=p.input_digest AND cp.packet_digest=p.context_packet->>'packetDigest'
            AND cp.attempt=(c.spec#>>'{parent,attempt}')::int
            AND cp.entry->>'type'='custom' AND cp.entry->>'customType'='skoob_subtask_result'
            AND cp.entry#>>'{data,taskId}'=c.slug AND cp.entry#>>'{data,inputDigest}'=c.input_digest
            AND COALESCE(cp.entry#>>'{data,executionEpoch}','1')=c.lease_epoch::text
            AND COALESCE(e.payload->>'executionEpoch','1')=c.lease_epoch::text
            AND cp.entry#>>'{data,status}'='completed'
            AND e.payload->>'taskId'=c.slug AND e.payload->>'inputDigest'=c.input_digest
            AND cp.entry#>>'{data,receiptDigest}'=e.payload->>'receiptDigest')`);
    return updated.rowCount ?? 0;
  }

  async complete(lease: AgentSubtaskLease, result: DelegatedTaskResult): Promise<void> {
    await this.locked(lease, async db => {
      const live = await db.query("SELECT 1 FROM agent_subtasks WHERE parent_task_slug=$1 AND owner_id=$2 AND status IN ('queued','running','uncertain') LIMIT 1", [lease.id, lease.ownerId]);
      if (live.rowCount && result.status === "completed") throw new Error("SUBTASK_CHILDREN_UNFINISHED");
      await this.insertEvent(db, lease, lease.epoch === 1 ? "receipt" : `receipt:${lease.epoch}`, "receipt", result);
      await db.query(`UPDATE agent_subtasks SET status=$2,result=$3,delivery_stage=$4,lease_owner=NULL,lease_expires_at=NULL,updated_at=now() WHERE slug=$1`,
        [lease.id, result.status, result, result.status === "completed" ? "validated" : "received"]);
    });
  }

  async cancel(ownerId: string, taskId: string, reason: string): Promise<void> {
    await this.cancelSubtree(ownerId, taskId, reason);
  }

  private async cancelRows(db: PoolClient, ownerId: string, taskId: string, reason: string, includeRoot: boolean): Promise<string[]> {
    const result = await db.query(`WITH RECURSIVE tree AS (
      SELECT slug FROM agent_subtasks WHERE slug=$1 AND owner_id=$2
      UNION ALL SELECT c.slug FROM agent_subtasks c JOIN tree p ON c.parent_task_slug=p.slug WHERE c.owner_id=$2
    ) UPDATE agent_subtasks s SET cancel_requested=true,
      status=CASE WHEN s.status<>'running' THEN 'cancelled' ELSE s.status END,
      result=CASE WHEN s.status<>'running' THEN COALESCE(s.result,$3::jsonb)||'{"status":"cancelled"}'::jsonb ELSE s.result END,updated_at=clock_timestamp()
      FROM tree WHERE s.slug=tree.slug AND s.owner_id=$2 AND ($4 OR s.slug<>$1)
        AND s.status IN ('queued','running','uncertain','partial','failed','needs_input') RETURNING s.slug`,
    [taskId, ownerId, JSON.stringify({ status: "cancelled", finishReason: "cancelled", error: reason, value: null, usage: [] }), includeRoot]);
    return result.rows.map(row => String(row.slug));
  }

  async cancelSubtree(ownerId: string, taskId: string, reason: string): Promise<string[]> {
    const task = await this.read(ownerId, taskId);
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      if (task.rootBudgetId) await db.query("SELECT 1 FROM agent_root_budgets WHERE slug=$1 AND owner_id=$2 FOR UPDATE", [task.rootBudgetId, ownerId]);
      const ids = await this.cancelRows(db, ownerId, taskId, reason, true);
      await db.query("COMMIT"); return ids;
    } catch (error) { await db.query("ROLLBACK"); throw error; }
    finally { db.release(); }
  }

  async preserveCancelled(lease: AgentSubtaskLease, result: DelegatedTaskResult): Promise<void> {
    await this.pool.query(`UPDATE agent_subtasks SET status='cancelled',result=$5,delivery_stage='received',lease_owner=NULL,lease_expires_at=NULL,updated_at=now()
      WHERE slug=$1 AND owner_id=$2 AND lease_owner=$3 AND lease_epoch=$4 AND cancel_requested`,
      [lease.id, lease.ownerId, lease.worker, lease.epoch, { ...result, status: "cancelled" }]);
  }

  async reconcileExpired(): Promise<void> {
    const expired = await this.pool.query(`SELECT ${columns} FROM agent_subtasks WHERE status='running' AND lease_expires_at<=clock_timestamp()`);
    for (const row of expired.rows) {
      const task = fromRow(row); const db = await this.pool.connect();
      try {
        await db.query("BEGIN");
        if (task.rootBudgetId) await db.query("SELECT 1 FROM agent_root_budgets WHERE slug=$1 AND owner_id=$2 FOR UPDATE", [task.rootBudgetId, task.ownerId]);
        const lost = await db.query(`UPDATE agent_subtasks SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'uncertain' END,
          lease_owner=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
          WHERE slug=$1 AND owner_id=$2 AND status='running' AND lease_expires_at<=clock_timestamp() RETURNING slug`, [task.id, task.ownerId]);
        if (lost.rowCount) await this.cancelRows(db, task.ownerId, task.id, "父任务租约失效", false);
        await db.query("COMMIT");
      } catch (error) { await db.query("ROLLBACK"); throw error; }
      finally { db.release(); }
    }
  }

  /** A verified receipt restores lost output; a persisted cancellation remains authoritative. */
  async recover(ownerId: string, taskId: string, attempt: number, inputDigest: string, result: DelegatedTaskResult, executionEpoch = 1): Promise<boolean> {
    const updated = await this.pool.query(`WITH recovery AS (
      SELECT CASE WHEN $5='completed' AND EXISTS (
        SELECT 1 FROM agent_subtasks child WHERE child.parent_task_slug=$1 AND child.owner_id=$2
          AND (child.status<>'completed' OR child.cancel_requested)
      ) THEN $6::jsonb || '{"status":"partial","finishReason":"recovered_requires_child_validation","error":"已找回交稿，子任务回执仍需原父流程核验"}'::jsonb
      ELSE $6::jsonb END AS receipt
    ) UPDATE agent_subtasks SET
      status=CASE WHEN cancel_requested OR status='cancelled' THEN 'cancelled' ELSE recovery.receipt->>'status' END,
      result=CASE WHEN cancel_requested OR status='cancelled' THEN recovery.receipt || '{"status":"cancelled"}'::jsonb ELSE recovery.receipt END,
      delivery_stage=CASE WHEN cancel_requested OR status='cancelled' OR recovery.receipt->>'status'<>'completed' THEN 'received' ELSE 'validated' END,updated_at=now()
      FROM recovery
      WHERE slug=$1 AND owner_id=$2 AND attempt=$3 AND input_digest=$4 AND lease_epoch=$7
        AND (status='uncertain' OR (status='cancelled' AND delivery_stage='pending'))`,
    [taskId, ownerId, attempt, inputDigest, result.status, result, executionEpoch]);
    return Boolean(updated.rowCount);
  }

  /** Called only after the original parent has durably saved its own receipt/checkpoint. */
  async consumed(ownerId: string, taskId: string, inputDigest: string, consumerRef: string, executionEpoch = 1): Promise<void> {
    const updated = await this.pool.query(`UPDATE agent_subtasks SET delivery_stage='consumed',consumer_ref=$4,updated_at=now()
      WHERE slug=$1 AND owner_id=$2 AND input_digest=$3 AND status='completed' AND NOT cancel_requested AND lease_epoch=$5
      AND NOT EXISTS (SELECT 1 FROM agent_subtask_events e WHERE e.task_id=slug AND e.attempt=agent_subtasks.attempt
        AND e.event_key='resume:'||lease_epoch::text AND e.payload ? 'continuationRef') AND
      (delivery_stage='validated' OR (delivery_stage='consumed' AND consumer_ref=$4))`, [taskId, ownerId, inputDigest, consumerRef, executionEpoch]);
    if (!updated.rowCount) throw new Error("SUBTASK_CONSUMPTION_CONFLICT");
  }

  async consumedContinuation(ownerId: string, taskId: string, inputDigest: string, ref: string, parent: DelegationParent): Promise<void> {
    if (ref !== delegationContinuationRef(taskId, parent) || !(parent.kind === 'general' || parent.kind === 'book-chat')) throw new Error("SUBTASK_CONSUMPTION_CONFLICT");
    const consumer = parent.kind === 'general' ? `general:${parent.runId}:${parent.stepKey}`
      : `book-chat:${parent.sessionId}:${parent.messageId}:${parent.stepKey}`;
    const updated = await this.pool.query(`UPDATE agent_subtasks s SET delivery_stage='consumed',consumer_ref=$6,updated_at=now()
      WHERE s.slug=$1 AND s.owner_id=$2 AND s.input_digest=$3 AND s.status='completed' AND NOT s.cancel_requested
      AND (s.delivery_stage='validated' OR (s.delivery_stage='consumed' AND s.consumer_ref=$6))
      AND EXISTS (SELECT 1 FROM agent_subtask_events e WHERE e.task_id=s.slug AND e.attempt=s.attempt
        AND e.event_key='resume:'||s.lease_epoch::text AND e.payload->>'continuationRef'=$4
        AND e.payload->'continuationParent'=$5::jsonb AND (e.payload->>'executionEpoch')::integer=s.lease_epoch)`,
    [taskId, ownerId, inputDigest, ref, parent, consumer]);
    if (!updated.rowCount) throw new Error("SUBTASK_CONSUMPTION_CONFLICT");
  }

  /** Repair a crash after the original parent committed its receipt but before its ACK. Never executes a task. */
  async reconcileConsumption(): Promise<number> {
    const updated = await this.pool.query(`WITH parents AS (
      SELECT s.slug,COALESCE(e.payload->'continuationParent',s.spec->'parent') AS parent,
        e.payload->>'continuationRef' AS continuation_ref
      FROM agent_subtasks s LEFT JOIN agent_subtask_events e ON e.task_id=s.slug AND e.attempt=s.attempt
        AND e.event_key='resume:'||s.lease_epoch::text
    ) UPDATE agent_subtasks s SET delivery_stage='consumed',updated_at=now(),
      consumer_ref=CASE p.parent->>'kind'
        WHEN 'general' THEN 'general:'||(p.parent->>'runId')||':'||(p.parent->>'stepKey')
        WHEN 'book-chat' THEN 'book-chat:'||(p.parent->>'sessionId')||':'||(p.parent->>'messageId')||':'||(p.parent->>'stepKey')
        WHEN 'creation' THEN 'creation:'||(p.parent->>'workflowId')||':'||(p.parent->>'stepId')||':'||(p.parent->>'attempt') END
      FROM parents p WHERE p.slug=s.slug AND s.status='completed' AND s.delivery_stage='validated' AND NOT s.cancel_requested AND (
        (p.parent->>'kind'='general' AND EXISTS (
          SELECT 1 FROM agent_run r
          JOIN agent_session session ON session.slug=r.session_id AND session.owner_user_id=r.owner_id
          JOIN agent_tool_call c ON c.run_id=r.slug AND c.logical_step_key=p.parent->>'stepKey'
          WHERE r.slug=p.parent->>'runId' AND r.session_id=p.parent->>'sessionId' AND r.owner_id=s.owner_id
            AND NOT r.cancel_requested AND r.status<>'cancelled'
            AND c.tool='delegate_task' AND c.status='succeeded' AND c.external_id=s.slug
            AND COALESCE(c.receipt#>>'{details,executionEpoch}','1')=s.lease_epoch::text
            AND (c.receipt#>>'{details,continuationRef}') IS NOT DISTINCT FROM p.continuation_ref
            AND c.receipt#>>'{details,taskId}'=s.slug AND c.receipt#>>'{details,status}'='completed'
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(r.checkpoint->'externalTasks','[]')) e
              WHERE e->>'kind'='agent_subtask' AND e->>'externalId'=s.slug AND e->>'resourceId'=s.slug
                AND e->>'stepKey'=p.parent->>'stepKey' AND e->>'callId'=c.slug AND e->>'state'='succeeded'
                AND e#>>'{metadata,inputDigest}'=s.input_digest
                AND (e#>>'{metadata,continuationRef}') IS NOT DISTINCT FROM p.continuation_ref)
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(r.checkpoint->'messages','[]')) m
              WHERE m->>'role'='toolResult' AND m->>'toolName'='delegate_task'
                AND (m->>'toolCallId'=p.parent->>'stepKey'
                  OR 'call-sha256:'||encode(sha256(convert_to(m->>'toolCallId','UTF8')),'hex')=p.parent->>'stepKey')
                AND m->>'isError'='false'
                AND m->'details'=c.receipt->'details')
        )) OR (p.parent->>'kind'='book-chat' AND EXISTS (
          SELECT 1 FROM agent_session session JOIN agent_session_event e ON e.session_id=session.slug
          WHERE session.slug=p.parent->>'sessionId' AND session.owner_user_id=s.owner_id
            AND e.type='message' AND e.payload->>'type'='message' AND e.payload->>'sessionId'=session.slug
            AND e.payload->>'requestId'=p.parent->>'messageId' AND e.payload->>'toolCallId'=p.parent->>'stepKey'
            AND e.payload->>'role'='toolResult' AND e.payload#>>'{message,role}'='toolResult'
            AND e.payload#>>'{message,toolCallId}'=p.parent->>'stepKey'
            AND e.payload#>>'{message,toolName}'='delegate_task' AND e.payload#>>'{message,isError}'='false'
            AND COALESCE(e.payload#>>'{message,details,executionEpoch}','1')=s.lease_epoch::text
            AND (e.payload#>>'{message,details,continuationRef}') IS NOT DISTINCT FROM p.continuation_ref
            AND e.payload#>>'{message,details,taskId}'=s.slug AND e.payload#>>'{message,details,inputDigest}'=s.input_digest
            AND e.payload#>>'{message,details,status}'='completed'
        )) OR (p.parent->>'kind'='creation' AND EXISTS (
          SELECT 1 FROM workflow_streams w
            JOIN workflow_steps step ON step.workflow_id=w.workflow_id AND step.step_id=p.parent->>'stepId',
            jsonb_array_elements(COALESCE(step.output_json->'reviewEvidenceRefs','[]'::jsonb)) evidence,
            jsonb_array_elements(s.spec#>'{context,evidence}') source
          WHERE w.workflow_id=p.parent->>'workflowId' AND w.owner_user_id=s.owner_id
            AND w.book_id=s.spec#>>'{context,bookId}' AND w.status<>'cancelled' AND w.mode='write'
            AND w.projection_version=w.version
            AND step.type='chapter_write'
            AND to_jsonb(step.attempt)=s.spec#>'{parent,attempt}'
            AND step.status IN ('completed','awaiting_review','confirmed')
            AND evidence->>'taskId'=s.slug AND evidence->>'inputDigest'=s.input_digest
            AND evidence->'parentExecution'=p.parent-'kind'
            AND source->>'ref'='review-snapshot' AND source->>'required'='true'
            AND evidence->>'sourceDigest'=source->>'digest'
        )))`);
    return (updated.rowCount ?? 0) + await this.reconcileNativeConsumption();
  }

  async events(ownerId: string, taskId: string, after = 0) {
    await this.read(ownerId, taskId);
    return (await this.pool.query(`SELECT sequence::integer,kind,payload FROM agent_subtask_events WHERE task_id=$1 AND sequence>$2 ORDER BY sequence LIMIT 200`, [taskId, after])).rows;
  }

  async modelRequestCount(ownerId: string, taskId: string, attempt: number, executionEpoch?: number): Promise<number> {
    await this.read(ownerId, taskId);
    const result = await this.pool.query(`SELECT count(*)::integer AS count FROM agent_subtask_events WHERE task_id=$1 AND attempt=$2 AND kind='model_result'
      AND ($3::integer IS NULL OR sequence>COALESCE((SELECT sequence FROM agent_subtask_events WHERE task_id=$1 AND attempt=$2 AND event_key='resume:'||$3::text),0))`, [taskId, attempt, executionEpoch ?? null]);
    return result.rows[0].count;
  }

  async latestProgress(ownerId: string, taskId: string): Promise<unknown> {
    await this.read(ownerId, taskId);
    return (await this.pool.query("SELECT payload FROM agent_subtask_events WHERE task_id=$1 AND kind='progress' ORDER BY sequence DESC LIMIT 1", [taskId])).rows[0]?.payload;
  }
}
