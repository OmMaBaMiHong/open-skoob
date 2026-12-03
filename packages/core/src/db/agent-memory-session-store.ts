import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { NativeSessionBinding, NativeSessionCheckpoint } from "../agent/delegation/session-contracts.js";
import { ContextPacketSchema } from "../agent/delegation/memory-contracts.js";
import type { AgentSubtaskLease } from "./agent-subtask-store.js";
import { subtaskDigest } from "./agent-subtask-store.js";

export interface SessionExecutionBinding extends NativeSessionBinding {
  ownerId: string;
  taskId: string;
  attempt: number;
  packetDigest: string;
  modelBindingId: string;
  allowedPaths: string[];
}

export interface AgentMemorySessionCheckpoint extends NativeSessionCheckpoint {
  logicalSessionId: string;
  leaseEpoch: number;
  content: string;
  nativeSessionId: string;
  taskId: string;
  attempt: number;
  inputDigest: string;
  packetDigest: string;
  modelBindingId: string;
  title: string | null;
  titleSource: string | null;
  titleUpdatedAt: string | null;
}

export interface NativeSessionValidation {
  leafId: string | null;
  nativeSessionId: string;
}

interface TaskRow {
  slug: string;
  owner_id: string;
  spec: AgentSubtaskLease["spec"];
  status: string;
  attempt: number;
  lease_epoch: number;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
  cancel_requested: boolean;
  context_packet: unknown;
  root_budget_id: string | null;
}

interface BindingRow {
  id: string;
  owner_id: string;
  logical_session_id: string;
  task_id: string;
  attempt: number;
  lease_epoch: number;
  lease_owner: string;
  epoch: number | string;
  path: string;
  packet_digest: string;
  input_digest: string;
  model_binding_id: string;
  restored_checkpoint_ref: string | null;
  released_at: Date | string | null;
  next_epoch?: number | string;
  status?: string;
  cancel_requested?: boolean;
  current_lease_epoch?: number;
  current_lease_owner?: string | null;
  lease_expires_at?: Date | string | null;
}

interface LogicalSessionRow {
  owner_id: string;
  logical_session_id: string;
  book_id: string | null;
  next_epoch: number | string;
}

interface CheckpointRow {
  logical_session_id: string;
  lease_epoch: number;
  reference: string;
  content: string;
  content_hash: string;
  leaf_id: string | null;
  native_session_id: string;
  task_id: string;
  attempt: number;
  input_digest: string;
  packet_digest: string;
  model_binding_id: string;
  title: string | null;
  title_source: string | null;
  title_updated_at: string | null;
}

const inactive = () => new Error("SESSION_BINDING_INACTIVE: task lease or native binding is no longer active");
const notFound = () => new Error("SESSION_CHECKPOINT_NOT_FOUND");

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function asNumber(value: number | string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error("SESSION_EPOCH_OUT_OF_RANGE");
  return parsed;
}

function timeMs(value: Date | string | null): number {
  if (value === null) return 0;
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function validatedPacket(lease: AgentSubtaskLease) {
  if (!lease.contextPacket) throw new Error("SESSION_CONTEXT_PACKET_REQUIRED");
  const packet = ContextPacketSchema.parse(lease.contextPacket);
  const { packetDigest, ...body } = packet;
  if (packetDigest !== subtaskDigest(body) || packet.taskId !== lease.id || packet.inputDigest !== lease.spec.inputDigest
    || subtaskDigest(packet.scope) !== subtaskDigest(lease.spec.context) || packet.modelBindingId !== lease.spec.modelBindingId
    || packet.rules !== lease.spec.systemPrompt || packet.objective !== lease.spec.instruction
    || packet.outputContract !== lease.spec.outputContract
    || packet.protectedInput.digest !== subtaskDigest(packet.protectedInput.content)
    || packet.scopeGrantId !== `scope-${subtaskDigest({ taskId: lease.id, scope: lease.spec.context, modelBindingId: lease.spec.modelBindingId })}`) {
    throw new Error("SESSION_CONTEXT_PACKET_CONFLICT");
  }
  return packet;
}

async function transaction<T>(pool: Pool, action: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const value = await action(db);
    await db.query("COMMIT");
    return value;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

async function databaseClock(db: PoolClient): Promise<number> {
  const result = await db.query<{ current_time: Date }>("SELECT clock_timestamp() AS current_time");
  return result.rows[0]!.current_time.getTime();
}

async function lockLease(db: PoolClient, lease: AgentSubtaskLease): Promise<TaskRow> {
  const result = await db.query<TaskRow>(`SELECT slug,owner_id,spec,status,attempt,lease_epoch,lease_owner,lease_expires_at,
    cancel_requested,context_packet,root_budget_id FROM agent_subtasks WHERE slug=$1 AND owner_id=$2 FOR UPDATE`, [lease.id, lease.ownerId]);
  const row = result.rows[0];
  if (!row || row.status !== "running" || row.cancel_requested || row.lease_owner !== lease.worker
    || Number(row.lease_epoch) !== lease.epoch || Number(row.attempt) !== lease.attempt
    || subtaskDigest(row.spec) !== subtaskDigest(lease.spec)) throw inactive();

  const packet = validatedPacket(lease);
  if (!row.context_packet || subtaskDigest(row.context_packet) !== subtaskDigest(packet)
    || row.root_budget_id !== packet.budgetGrantId) throw new Error("SESSION_CONTEXT_PACKET_CONFLICT");
  if (timeMs(row.lease_expires_at) <= await databaseClock(db)) throw inactive();
  return row;
}

function bindingPath(row: Pick<BindingRow, "logical_session_id" | "id" | "epoch">): string {
  return `/skoob-sessions/${row.logical_session_id}/${row.id}-${asNumber(row.epoch)}.jsonl`;
}

function publicBinding(row: BindingRow): SessionExecutionBinding {
  const epoch = asNumber(row.epoch);
  const path = bindingPath({ ...row, epoch });
  if (row.path !== path) throw new Error("SESSION_BINDING_PATH_CONFLICT");
  return {
    id: row.id,
    logicalSessionId: row.logical_session_id,
    epoch,
    path,
    ...(row.restored_checkpoint_ref ? { restoredCheckpoint: row.restored_checkpoint_ref } : {}),
    ownerId: row.owner_id,
    taskId: row.task_id,
    attempt: Number(row.attempt),
    packetDigest: row.packet_digest,
    modelBindingId: row.model_binding_id,
    allowedPaths: [path, `${path}.bak`],
  };
}

function matchesLease(row: BindingRow, lease: AgentSubtaskLease, binding: SessionExecutionBinding): boolean {
  return row.id === binding.id && row.owner_id === lease.ownerId && row.owner_id === binding.ownerId
    && row.task_id === lease.id && row.task_id === binding.taskId && Number(row.attempt) === lease.attempt
    && Number(row.attempt) === binding.attempt && Number(row.lease_epoch) === lease.epoch
    && row.lease_owner === lease.worker && row.logical_session_id === binding.logicalSessionId
    && asNumber(row.epoch) === binding.epoch && row.path === binding.path
    && row.packet_digest === binding.packetDigest && row.packet_digest === lease.contextPacket?.packetDigest
    && row.model_binding_id === binding.modelBindingId && row.model_binding_id === lease.spec.modelBindingId;
}

async function lockBinding(
  db: PoolClient,
  lease: AgentSubtaskLease,
  binding: SessionExecutionBinding,
  logical: LogicalSessionRow,
): Promise<BindingRow> {
  const result = await db.query<BindingRow>(`SELECT * FROM agent_memory_session_bindings
    WHERE id=$1 AND owner_id=$2 AND logical_session_id=$3 FOR UPDATE`,
  [binding.id, binding.ownerId, binding.logicalSessionId]);
  const row = result.rows[0];
  if (!row || !matchesLease(row, lease, binding) || row.released_at !== null
    || asNumber(logical.next_epoch) !== asNumber(row.epoch)) throw inactive();
  return row;
}

async function lockLogicalSession(db: PoolClient, ownerId: string, logicalSessionId: string): Promise<LogicalSessionRow> {
  const result = await db.query<LogicalSessionRow>(`SELECT owner_id,logical_session_id,book_id,next_epoch
    FROM agent_memory_session_logicals WHERE owner_id=$1 AND logical_session_id=$2 FOR UPDATE`, [ownerId, logicalSessionId]);
  if (!result.rows[0]) throw inactive();
  return result.rows[0];
}

async function lockBookForLease(db: PoolClient, lease: AgentSubtaskLease): Promise<void> {
  const bookId = lease.spec.context.bookId;
  if (!bookId) return;
  const result = await db.query<{ owner_user_id: string | null }>(
    "SELECT owner_user_id FROM book WHERE slug=$1 FOR UPDATE", [bookId]);
  if (!result.rows[0] || result.rows[0].owner_user_id !== lease.ownerId) {
    throw new Error("SESSION_BOOK_SCOPE_NOT_FOUND");
  }
}

async function lockLogicalSessionForLease(
  db: PoolClient,
  lease: AgentSubtaskLease,
  binding: SessionExecutionBinding,
): Promise<LogicalSessionRow> {
  // Keep the same book -> logical order as deleteBook. This prevents a
  // storage/checkpoint transaction from running against a book while its
  // deletion is waiting to cascade the session rows.
  await lockBookForLease(db, lease);
  const logical = await lockLogicalSession(db, lease.ownerId, binding.logicalSessionId);
  if (logical.book_id !== (lease.spec.context.bookId ?? null)) throw new Error("SESSION_BOOK_SCOPE_CONFLICT");
  return logical;
}

async function setStorageScope(db: PoolClient, row: BindingRow): Promise<void> {
  const path = bindingPath(row);
  await db.query(`SELECT set_config('skoob.owner_id',$1,true),set_config('skoob.binding_id',$2,true),
    set_config('skoob.epoch',$3,true),set_config('skoob.primary_path',$4,true),set_config('skoob.backup_path',$5,true)`,
  [row.owner_id, row.id, String(asNumber(row.epoch)), path, `${path}.bak`]);
  await db.query("SET LOCAL ROLE skoob_omp_session_storage");
}

async function assertLeaseStillLive(db: PoolClient, row: TaskRow): Promise<void> {
  if (row.lease_expires_at === null || timeMs(row.lease_expires_at) <= await databaseClock(db)) throw inactive();
}

function checkpointFromRow(row: CheckpointRow): AgentMemorySessionCheckpoint {
  if (row.content_hash !== sha256(row.content)) throw new Error("SESSION_CHECKPOINT_HASH_CONFLICT");
  return {
    logicalSessionId: row.logical_session_id,
    leaseEpoch: Number(row.lease_epoch),
    reference: row.reference,
    contentHash: row.content_hash,
    leafId: row.leaf_id,
    content: row.content,
    nativeSessionId: row.native_session_id,
    taskId: row.task_id,
    attempt: Number(row.attempt),
    inputDigest: row.input_digest,
    packetDigest: row.packet_digest,
    modelBindingId: row.model_binding_id,
    title: row.title,
    titleSource: row.title_source,
    titleUpdatedAt: row.title_updated_at,
  };
}

export class AgentMemorySessionStore {
  constructor(readonly pool: Pool) {}

  async tryBind(lease: AgentSubtaskLease, logicalKey: string, resumeCheckpoint?: string): Promise<SessionExecutionBinding | null> {
    if (typeof logicalKey !== "string" || logicalKey.length < 1 || logicalKey.length > 2048) {
      throw new Error("SESSION_LOGICAL_KEY_INVALID");
    }
    const packet = validatedPacket(lease);
    const logicalSessionId = subtaskDigest({ ownerId: lease.ownerId, logicalKey });
    const bookId = lease.spec.context.bookId ?? null;

    return transaction(this.pool, async db => {
      // Match deleteBook's lock order: book, logical session, task, then binding.
      // Holding the book row prevents deletion from purging logical rows before
      // a concurrent bind inserts its session record.
      await lockBookForLease(db, lease);

      await db.query(`INSERT INTO agent_memory_session_logicals(owner_id,logical_session_id,book_id)
        VALUES($1,$2,$3) ON CONFLICT(owner_id,logical_session_id) DO NOTHING`, [lease.ownerId, logicalSessionId, bookId]);
      const logicalRow = await lockLogicalSession(db, lease.ownerId, logicalSessionId);
      if (logicalRow.book_id !== bookId) throw new Error("SESSION_BOOK_SCOPE_CONFLICT");
      const task = await lockLease(db, lease);
      await assertLeaseStillLive(db, task);

      const previousAttempt = await db.query<BindingRow>(`SELECT * FROM agent_memory_session_bindings
        WHERE owner_id=$1 AND logical_session_id=$2 AND task_id=$3 AND attempt=$4 AND lease_epoch=$5 FOR UPDATE`,
      [lease.ownerId, logicalSessionId, lease.id, lease.attempt, lease.epoch]);
      await assertLeaseStillLive(db, task);
      if (previousAttempt.rows[0]) {
        const existing = previousAttempt.rows[0];
        if (resumeCheckpoint && existing.restored_checkpoint_ref !== resumeCheckpoint) throw new Error("SESSION_RESUME_CHECKPOINT_MISMATCH");
        if (existing.released_at !== null) throw new Error("SESSION_BINDING_RELEASED");
        const result = await db.query<{ next_epoch: number | string }>(`SELECT next_epoch FROM agent_memory_session_logicals
          WHERE owner_id=$1 AND logical_session_id=$2`, [lease.ownerId, logicalSessionId]);
        if (asNumber(result.rows[0]!.next_epoch) !== asNumber(existing.epoch)) throw inactive();
        return publicBinding(existing);
      }

      const old = await db.query<BindingRow>(`SELECT b.*,s.status,s.cancel_requested,s.lease_epoch AS current_lease_epoch,
        s.lease_owner AS current_lease_owner,s.lease_expires_at FROM agent_memory_session_bindings b
        JOIN agent_subtasks s ON s.slug=b.task_id WHERE b.owner_id=$1 AND b.logical_session_id=$2 AND b.released_at IS NULL
        FOR UPDATE OF b,s`, [lease.ownerId, logicalSessionId]);
      let staleBinding: BindingRow | undefined;
      if (old.rows[0]) {
        const previous = old.rows[0];
        const active = previous.status === "running" && !previous.cancel_requested
          && Number(previous.current_lease_epoch) === Number(previous.lease_epoch)
          && previous.current_lease_owner === previous.lease_owner
          && timeMs(previous.lease_expires_at ?? null) > await databaseClock(db);
        if (active) {
          await assertLeaseStillLive(db, task);
          return null;
        }
        staleBinding = previous;
      }
      await assertLeaseStillLive(db, task);
      if (staleBinding) {
        await db.query("UPDATE agent_memory_session_bindings SET released_at=clock_timestamp() WHERE id=$1 AND released_at IS NULL", [staleBinding.id]);
      }

      await assertLeaseStillLive(db, task);

      const priorCheckpoint = resumeCheckpoint ? await db.query<CheckpointRow>(`SELECT c.* FROM agent_memory_session_checkpoints c
        JOIN agent_memory_session_bindings b ON b.id=c.binding_id
        JOIN agent_subtask_events e ON e.task_id=c.task_id AND e.attempt=c.attempt AND e.event_key=$8
        WHERE c.owner_id=$1 AND c.logical_session_id=$2 AND c.reference=$3 AND c.task_id=$4 AND c.attempt=$5
          AND c.input_digest=$6 AND c.packet_digest=$7 AND c.model_binding_id=$9
          AND b.lease_epoch=$10 AND e.payload->>'checkpointRef'=c.reference`,
      [lease.ownerId, logicalSessionId, resumeCheckpoint, lease.id, lease.attempt, packet.inputDigest, packet.packetDigest,
        `resume:${lease.epoch}`, packet.modelBindingId, lease.epoch - 1]) : await db.query<CheckpointRow>(`SELECT c.* FROM agent_memory_session_checkpoints c
        JOIN agent_memory_session_bindings b ON b.id=c.binding_id
        JOIN agent_subtasks s ON s.slug=b.task_id
        WHERE c.owner_id=$1 AND c.logical_session_id=$2 AND b.model_binding_id=$3
          AND s.status='completed' AND s.delivery_stage='consumed' AND NOT s.cancel_requested
        ORDER BY c.created_at DESC,c.reference DESC LIMIT 1`, [lease.ownerId, logicalSessionId, packet.modelBindingId]);
      const checkpoint = priorCheckpoint.rows[0];
      if (resumeCheckpoint && !checkpoint) throw new Error("SESSION_RESUME_CHECKPOINT_MISMATCH");
      if (checkpoint && checkpoint.content_hash !== sha256(checkpoint.content)) throw new Error("SESSION_CHECKPOINT_HASH_CONFLICT");

      const id = randomUUID();
      const epoch = asNumber(logicalRow.next_epoch) + 1;
      const path = `/skoob-sessions/${logicalSessionId}/${id}-${epoch}.jsonl`;
      await db.query(`UPDATE agent_memory_session_logicals SET next_epoch=$3
        WHERE owner_id=$1 AND logical_session_id=$2`, [lease.ownerId, logicalSessionId, epoch]);
      const inserted = await db.query<BindingRow>(`INSERT INTO agent_memory_session_bindings
        (id,owner_id,logical_session_id,task_id,attempt,lease_epoch,lease_owner,epoch,path,packet_digest,input_digest,model_binding_id,restored_checkpoint_ref)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [id, lease.ownerId, logicalSessionId, lease.id, lease.attempt, lease.epoch, lease.worker, epoch, path,
        packet.packetDigest, packet.inputDigest, packet.modelBindingId, checkpoint?.reference ?? null]);
      const bindingRow = inserted.rows[0]!;
      if (checkpoint) {
        await assertLeaseStillLive(db, task);
        await setStorageScope(db, bindingRow);
        await db.query(`INSERT INTO omp_session_files(path,content,mtime_ms,title,title_source,title_updated_at)
          VALUES($1,$2,$3,$4,$5,$6)`, [path, checkpoint.content, Date.now(), checkpoint.title, checkpoint.title_source, checkpoint.title_updated_at]);
      }
      await assertLeaseStillLive(db, task);
      return publicBinding(bindingRow);
    });
  }

  async withStorage<T>(
    lease: AgentSubtaskLease,
    binding: SessionExecutionBinding,
    callback: (db: PoolClient) => Promise<T>,
  ): Promise<T> {
    return transaction(this.pool, async db => {
      const logical = await lockLogicalSessionForLease(db, lease, binding);
      const task = await lockLease(db, lease);
      const row = await lockBinding(db, lease, binding, logical);
      await assertLeaseStillLive(db, task);
      await setStorageScope(db, row);
      const result = await callback(db);
      await assertLeaseStillLive(db, task);
      return result;
    });
  }

  async checkpoint(
    lease: AgentSubtaskLease,
    binding: SessionExecutionBinding,
    validate: (content: string) => NativeSessionValidation,
  ): Promise<NativeSessionCheckpoint> {
    return transaction(this.pool, async db => {
      const logical = await lockLogicalSessionForLease(db, lease, binding);
      const task = await lockLease(db, lease);
      const row = await lockBinding(db, lease, binding, logical);
      const existing = await db.query<CheckpointRow>("SELECT * FROM agent_memory_session_checkpoints WHERE binding_id=$1 FOR UPDATE", [row.id]);
      await assertLeaseStillLive(db, task);
      await setStorageScope(db, row);
      const contentResult = await db.query<{ content: string }>("SELECT content FROM omp_session_files WHERE path=$1 FOR UPDATE", [row.path]);
      const content = contentResult.rows[0]?.content;
      if (content === undefined) throw new Error("SESSION_CHECKPOINT_MISSING");
      const fileMetadata = await db.query<{ title: string | null; title_source: string | null; title_updated_at: string | null }>(
        "SELECT title,title_source,title_updated_at FROM omp_session_files WHERE path=$1", [row.path]);
      const metadata = fileMetadata.rows[0]!;
      const contentHash = sha256(content);
      if (existing.rows[0]) {
        if (existing.rows[0].content_hash !== contentHash || existing.rows[0].content !== content
          || existing.rows[0].title !== metadata.title || existing.rows[0].title_source !== metadata.title_source
          || existing.rows[0].title_updated_at !== metadata.title_updated_at) {
          throw new Error("SESSION_CHECKPOINT_IMMUTABLE_CONFLICT");
        }
        await assertLeaseStillLive(db, task);
        return { reference: existing.rows[0].reference, contentHash, leafId: existing.rows[0].leaf_id };
      }

      const validated = validate(content);
      if (!validated || typeof validated.nativeSessionId !== "string" || validated.nativeSessionId.length === 0
        || (validated.leafId !== null && (typeof validated.leafId !== "string" || validated.leafId.length === 0))) {
        throw new Error("SESSION_CHECKPOINT_INVALID");
      }
      const reference = `omp-pg:${randomUUID()}`;
      await db.query("RESET ROLE");
      await db.query(`INSERT INTO agent_memory_session_checkpoints
        (reference,owner_id,logical_session_id,binding_id,task_id,attempt,input_digest,packet_digest,model_binding_id,
         native_session_id,content,content_hash,leaf_id,title,title_source,title_updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [reference, row.owner_id, row.logical_session_id, row.id, row.task_id, row.attempt, row.input_digest,
        row.packet_digest, row.model_binding_id, validated.nativeSessionId, content, contentHash, validated.leafId,
        metadata.title, metadata.title_source, metadata.title_updated_at]);
      await assertLeaseStillLive(db, task);
      return { reference, contentHash, leafId: validated.leafId };
    });
  }

  async release(lease: AgentSubtaskLease, binding: SessionExecutionBinding): Promise<void> {
    await transaction(this.pool, async db => {
      await lockLogicalSessionForLease(db, lease, binding);
      const result = await db.query<BindingRow>(`SELECT * FROM agent_memory_session_bindings
        WHERE id=$1 AND owner_id=$2 AND task_id=$3 FOR UPDATE`, [binding.id, lease.ownerId, lease.id]);
      const row = result.rows[0];
      if (!row || !matchesLease(row, lease, binding)) throw inactive();
      if (row.released_at === null) {
        await db.query("UPDATE agent_memory_session_bindings SET released_at=clock_timestamp() WHERE id=$1 AND released_at IS NULL", [row.id]);
      }
      // The immutable checkpoint is the resume source. A released, byte-identical
      // working file is a disposable copy; unique/unsealed tails are retained.
      // Housekeeping must never turn successful session release into a failure.
      await db.query("SAVEPOINT session_copy_cleanup");
      try {
        const saved = await db.query<CheckpointRow>("SELECT * FROM agent_memory_session_checkpoints WHERE binding_id=$1 AND owner_id=$2", [row.id, row.owner_id]);
        const checkpoint = saved.rows[0];
        if (checkpoint && checkpoint.content_hash === sha256(checkpoint.content)) {
          await setStorageScope(db, row);
          await db.query(`DELETE FROM omp_session_files WHERE binding_id=$1 AND owner_id=$2
            AND epoch=$3 AND content=$4 AND title IS NOT DISTINCT FROM $5
            AND title_source IS NOT DISTINCT FROM $6 AND title_updated_at IS NOT DISTINCT FROM $7`,
          [row.id, row.owner_id, row.epoch, checkpoint.content, checkpoint.title, checkpoint.title_source, checkpoint.title_updated_at]);
          await db.query("RESET ROLE");
        }
        await db.query("RELEASE SAVEPOINT session_copy_cleanup");
      } catch {
        await db.query("ROLLBACK TO SAVEPOINT session_copy_cleanup");
        await db.query("RELEASE SAVEPOINT session_copy_cleanup");
        console.warn("[session-memory] duplicate working-copy cleanup deferred");
      }
    });
  }

  async readCheckpoint(ownerId: string, reference: string): Promise<AgentMemorySessionCheckpoint> {
    if (!reference.startsWith("session-pg:") && !reference.startsWith("omp-pg:")) throw notFound();
    const result = await this.pool.query<CheckpointRow>(`SELECT c.*,b.lease_epoch FROM agent_memory_session_checkpoints c
      JOIN agent_memory_session_bindings b ON b.id=c.binding_id WHERE c.owner_id=$1 AND c.reference=$2`, [ownerId, reference]);
    if (!result.rows[0]) throw notFound();
    return checkpointFromRow(result.rows[0]);
  }
}
