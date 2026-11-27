/**
 * 工作流事件存储（Postgres）—— 工作流的唯一事实来源。
 *
 * 拆到第几批、哪一步失败、恢复过几次，全部只在这里。原来落在
 * `.skoob/workflow.db`（node:sqlite）：单机文件，换台机器接不上，多进程抢不到
 * lease，「网页端/APP 直接用平台环境」那条路走不通。
 *
 * 与 SQLite 版语义完全一致，只是接口从同步改成异步（pg 客户端是异步的）：
 *   append   乐观并发 —— 版本对不上就抛 WorkflowVersionConflictError
 *   claim    同一工作流同一时刻只有一个进程能推进
 *   lease    进程被 kill 时来不及释放，靠过期回收
 *
 * 【为什么不降级】
 * `packages/core/src/db/pool.ts` 里的 query() 在数据库不可用时返回空数组而不抛，
 * 因为资产登记是增量能力，挂了不该拦住创作。这里**正相反**：事件日志是工作流的
 * 全部事实，静默降级会让「读不到事件」看起来像「工作流不存在」，接着就是重复建
 * 任务、进度归零、已完成的步骤重跑。所以这里直连连接池、让错误抛出去。
 */
import { randomUUID } from "node:crypto";
import { currentUserId } from "../llm/credential-port.js";
import { appendWorkbenchEvent, migrateWorkbenchEvents } from "../db/workbench-events.js";
import { projectWorkflow } from "./projection.js";
import { AUTOMATIC_RETRY_LIMIT, automaticRetryDelaySeconds, countAutomaticWorkflowResumes, isWorkflowAutomaticallyRunnable } from "./retry-policy.js";
import type { WorkflowSnapshot } from "./contracts.js";
import type { Pool, PoolClient } from "pg";
import type {
  PersistedWorkflowEvent,
  WorkflowEventInput,
} from "./contracts.js";
import {
  assertIdentifier, assertPositiveLease, assertTimestamp,
  isWorkflowEventType, WorkflowVersionConflictError,
} from "./event-store-shared.js";

/** 明确错误、认不出的错误或自动重试用完后的 park 时长（秒）；默认 10 年，只等用户手动恢复。 */
const WORKFLOW_PARK_SECONDS = Math.max(
  automaticRetryDelaySeconds(AUTOMATIC_RETRY_LIMIT),
  Number(process.env.SKOOB_WORKFLOW_PARK_SECONDS ?? 315_360_000) || 315_360_000,
);

export interface PgWorkflowEventStoreOptions {
  readonly pool: Pool;
  readonly now?: () => Date;
  readonly idFactory?: () => string;
}

interface EventRow {
  readonly event_id: string;
  readonly workflow_id: string;
  readonly sequence: number;
  readonly type: string;
  readonly occurred_at: string;
  readonly data_json: string;
  readonly causation_id: string | null;
  readonly correlation_id: string | null;
}

export class PgWorkflowEventStore {
  private readonly pool: Pool;
  private readonly now: () => Date;
  private readonly idFactory: () => string;

  constructor(options: PgWorkflowEventStoreOptions) {
    this.pool = options.pool;
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => randomUUID());
  }

  /** 建表（幂等）。进程启动时调一次。 */
  async migrate(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS workflow_streams (
        workflow_id   text PRIMARY KEY,
        version       integer NOT NULL CHECK (version >= 0),
        -- 谁跑的这个工作流。可空：后台工厂跑的不属于谁。
        owner_user_id text
      );
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS owner_user_id text;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS snapshot_json jsonb;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS status text;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS book_id text;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS execution_fence text;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS execution_host text NOT NULL DEFAULT 'shared';
      ALTER TABLE workflow_streams ALTER COLUMN execution_host SET DEFAULT coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared');
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS next_run_at timestamptz NOT NULL DEFAULT now();
      CREATE INDEX IF NOT EXISTS workflow_streams_execution_due ON workflow_streams(execution_host,status,next_run_at);
      CREATE INDEX IF NOT EXISTS workflow_streams_due ON workflow_streams (status, next_run_at);
      CREATE INDEX IF NOT EXISTS workflow_streams_mode_due ON workflow_streams ((snapshot_json->>'mode'),status,next_run_at);
      CREATE TABLE IF NOT EXISTS workflow_events (
        event_id       text PRIMARY KEY,
        workflow_id    text NOT NULL REFERENCES workflow_streams(workflow_id),
        sequence       integer NOT NULL CHECK (sequence > 0),
        type           text NOT NULL,
        occurred_at    text NOT NULL,
        data_json      text NOT NULL,
        causation_id   text,
        correlation_id text,
        UNIQUE (workflow_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_events_stream
        ON workflow_events (workflow_id, sequence);
      CREATE INDEX IF NOT EXISTS idx_workflow_events_correlation
        ON workflow_events (correlation_id) WHERE correlation_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS workflow_leases (
        workflow_id      text PRIMARY KEY REFERENCES workflow_streams(workflow_id),
        owner_id         text NOT NULL,
        lease_expires_at bigint NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_leases_owner
        ON workflow_leases (owner_id);
    `);
    await migrateWorkbenchEvents(this.pool);
  }

  /**
   * 追加事件（乐观并发）。
   *
   * `expectedVersion` 对不上就抛 —— 两个进程同时推进同一个工作流时，后写的
   * 那个必须失败，而不是把事件插在错误的位置上。
   */
  async append(
    workflowId: string,
    expectedVersion: number,
    inputs: ReadonlyArray<WorkflowEventInput>,
    options?: { currentHostOnly?: boolean },
  ): Promise<ReadonlyArray<PersistedWorkflowEvent>> {
    assertIdentifier(workflowId, "workflowId");
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      throw new Error("expectedVersion must be a non-negative integer.");
    }
    if (inputs.length === 0) return [];

    return this.transaction(async (client) => {
      /*
       * 认主就放在这里：所有工作流都从这条 INSERT 开始，一个地方写完，
       * 不用在每个启动入口上各补一次（补漏一个就是一批没主人的工作流，
       * 而「没主人」= 人人可读）。
       *
       * COALESCE 保留已有主人：后续追加事件的可能是后台任务（没有身份），
       * 不能把主人抹成 NULL。
       */
      await client.query(
        `INSERT INTO workflow_streams (workflow_id, version, owner_user_id) VALUES ($1, 0, $2)
         ON CONFLICT (workflow_id) DO UPDATE SET
           owner_user_id = COALESCE(workflow_streams.owner_user_id, EXCLUDED.owner_user_id)`,
        [workflowId, currentUserId()],
      );
      // FOR UPDATE：把这一行锁到事务结束，别的进程读到的就是提交后的版本。
      const current = await client.query<{ version: number; execution_fence: string | null; here: boolean }>(
        "SELECT version,execution_fence,execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AS here FROM workflow_streams WHERE workflow_id = $1 FOR UPDATE",
        [workflowId],
      );
      // A background scan may be stale after an explicit host handoff.
      // Skip its transition under the same row lock used by that handoff.
      if (options?.currentHostOnly && !current.rows[0]?.here) return [];
      const actualVersion = current.rows[0]?.version ?? 0;
      const fence=current.rows[0]?.execution_fence;
      if(fence && fence!=="preparing" && !fence.startsWith("local:") && !(fence.startsWith("remote:") && Number(fence.slice(7))<=this.now().getTime()))throw new Error("BOOK_EXECUTION_TRANSFERRED");
      if (actualVersion !== expectedVersion) {
        throw new WorkflowVersionConflictError(workflowId, expectedVersion, actualVersion);
      }

      const events: PersistedWorkflowEvent[] = [];
      for (const [index, input] of inputs.entries()) {
        if (!isWorkflowEventType(input.type)) {
          throw new Error(`Unsupported workflow event type: ${String(input.type)}.`);
        }
        const event: PersistedWorkflowEvent = {
          id: input.id ?? this.idFactory(),
          workflowId,
          sequence: expectedVersion + index + 1,
          type: input.type,
          occurredAt: input.occurredAt ?? this.now().toISOString(),
          data: input.data,
          causationId: input.causationId ?? null,
          correlationId: input.correlationId ?? null,
        };
        assertIdentifier(event.id, "eventId");
        assertTimestamp(event.occurredAt, "occurredAt");
        await client.query(
          `INSERT INTO workflow_events (
             event_id, workflow_id, sequence, type, occurred_at, data_json,
             causation_id, correlation_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            event.id, workflowId, event.sequence, event.type, event.occurredAt,
            JSON.stringify(event.data), event.causationId, event.correlationId,
          ],
        );
        events.push(event);
      }

      const updated = await client.query(
        "UPDATE workflow_streams SET version = $2 WHERE workflow_id = $1 AND version = $3",
        [workflowId, expectedVersion + inputs.length, expectedVersion],
      );
      if (updated.rowCount !== 1) {
        throw new WorkflowVersionConflictError(workflowId, expectedVersion, actualVersion);
      }
      const history = await client.query<EventRow>(
        "SELECT * FROM workflow_events WHERE workflow_id = $1 ORDER BY sequence", [workflowId],
      );
      const all = history.rows.map(toEvent);
      const plan = all[0]?.data.plan as { id?: string; mode?: string; steps?: Array<{ input?: { bookId?: string } }> } | undefined;
      // The low-level event store also accepts opaque event payloads. Project
      // only complete workflow plans; preserve their original data_json bytes.
      if (plan?.id && plan.mode && plan.steps?.length) {
        const snapshot = projectWorkflow(all);
        const bookId = plan.mode === "write" ? plan.steps[0]?.input?.bookId : undefined;
        const resumes = countAutomaticWorkflowResumes(all);
        // Transient failures retry at 10s/20s/40s; fatal, unknown or exhausted ones wait for the user.
        const retrySeconds = snapshot.status === "failed"
          ? (isWorkflowAutomaticallyRunnable(snapshot, resumes) ? automaticRetryDelaySeconds(resumes) : WORKFLOW_PARK_SECONDS)
          : 0;
        await client.query(
          "UPDATE workflow_streams SET snapshot_json=$2::jsonb, status=$3, book_id=$4, next_run_at=now()+($5 * interval '1 second') WHERE workflow_id=$1",
          [workflowId, JSON.stringify(snapshot), snapshot.status, bookId ?? null, retrySeconds],
        );
        if (bookId) await appendWorkbenchEvent(client, bookId, "creation-loop:advanced", {
          bookId, loopId: workflowId, status: snapshot.status, currentStepId: snapshot.currentStepId, version: snapshot.version,
        });
      }
      return events;
    });
  }

  async read(
    workflowId: string,
    afterSequence = 0,
  ): Promise<ReadonlyArray<PersistedWorkflowEvent>> {
    assertIdentifier(workflowId, "workflowId");
    const result = await this.pool.query<EventRow>(
      `SELECT event_id, workflow_id, sequence, type, occurred_at, data_json,
              causation_id, correlation_id
         FROM workflow_events
        WHERE workflow_id = $1 AND sequence > $2
        ORDER BY sequence`,
      [workflowId, afterSequence],
    );
    return result.rows.map(toEvent);
  }

  async version(workflowId: string): Promise<number> {
    assertIdentifier(workflowId, "workflowId");
    const result = await this.pool.query<{ version: number }>(
      "SELECT version FROM workflow_streams WHERE workflow_id = $1",
      [workflowId],
    );
    return result.rows[0]?.version ?? 0;
  }

  async snapshot(workflowId: string): Promise<WorkflowSnapshot | null> {
    const result = await this.pool.query<{ snapshot_json: WorkflowSnapshot | null }>(
      "SELECT snapshot_json FROM workflow_streams WHERE workflow_id=$1", [workflowId],
    );
    const cached = result.rows[0]?.snapshot_json;
    if (cached) {
      // Older projections could lose the active step after resume while keeping
      // its attempted draft pending. Read only those inconsistent caches from
      // the event source; the next normal append will persist a fresh snapshot.
      if ((cached.status === "paused" || cached.status === "running") && cached.currentStepId === null
        && cached.steps.some(step => step.attempt > 0 && (step.status === "pending" || step.status === "running" || step.status === "paused"))) {
        const history = await this.read(workflowId);
        if (history.length) return projectWorkflow(history);
      }
      return cached;
    }
    const events = await this.read(workflowId);
    if (!events.length) return null;
    const snapshot = projectWorkflow(events);
    // Lazy, version-checked backfill for existing books. Concurrent progress
    // must never be overwritten by a snapshot computed from an older version.
    await this.pool.query(
      "UPDATE workflow_streams SET snapshot_json=$2::jsonb,status=$3 WHERE workflow_id=$1 AND version=$4 AND snapshot_json IS NULL",
      [workflowId, JSON.stringify(snapshot), snapshot.status, snapshot.version],
    );
    return snapshot;
  }

  async listRunnableWorkflowIds(mode?: string): Promise<ReadonlyArray<string>> {
    const result = await this.pool.query<{ workflow_id: string }>(
      `SELECT workflow_id FROM workflow_streams s WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND (execution_fence IS NULL OR (execution_fence LIKE 'remote:%' AND substring(execution_fence from 8)::bigint <= $1) OR (execution_fence LIKE 'local:%' AND substring(execution_fence from 7)::bigint > $1)) AND (status IS NULL OR status IN ('queued','running','failed')) ${mode ? "AND snapshot_json->>'mode'=$2" : ""} AND next_run_at <= now() AND NOT EXISTS (SELECT 1 FROM workflow_leases l WHERE l.workflow_id=s.workflow_id AND l.lease_expires_at > $1) ORDER BY next_run_at, workflow_id LIMIT 1000`,
      mode ? [this.now().getTime(),mode] : [this.now().getTime()],
    );
    return result.rows.map((row) => row.workflow_id);
  }

  async listWorkflowIds(): Promise<ReadonlyArray<string>> {
    const result = await this.pool.query<{ workflow_id: string }>(
      "SELECT workflow_id FROM workflow_streams ORDER BY workflow_id",
    );
    return result.rows.map((row) => row.workflow_id);
  }

  /** Explicit continuation changes where the next step executes. Background
   * discovery never calls this. Use the same row lock as claim(), so an active
   * step remains with its current executor until its existing lease drains. */
  async bindExecutionHost(workflowId: string): Promise<boolean> {
    return this.transaction(async db => {
      const found = await db.query<{ here: boolean }>(`SELECT execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AS here
        FROM workflow_streams WHERE workflow_id=$1 FOR UPDATE`, [workflowId]);
      if (!found.rows[0]) throw new Error(`Workflow ${workflowId} not found.`);
      if (found.rows[0].here) return true;
      if ((await db.query("SELECT 1 FROM workflow_leases WHERE workflow_id=$1 AND lease_expires_at>$2", [workflowId, this.now().getTime()])).rowCount) return false;
      await db.query(`UPDATE workflow_streams SET execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') WHERE workflow_id=$1`, [workflowId]);
      await db.query(`UPDATE book SET execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') WHERE slug=(SELECT book_id FROM workflow_streams WHERE workflow_id=$1)`, [workflowId]);
      return true;
    });
  }

  /**
   * 抢占推进权。
   *
   * 锁定任务流并检查作品删除标记；租约仅允许无人持有、已过期或当前持有者续用。
   */
  async claim(workflowId: string, ownerId: string, leaseMs: number): Promise<boolean> {
    assertIdentifier(workflowId, "workflowId");
    assertIdentifier(ownerId, "ownerId");
    assertPositiveLease(leaseMs);
    return this.transaction(async db => {
      const stream = await db.query<{ book_id: string | null; version: number; execution_fence: string | null; here: boolean }>(
        "SELECT book_id,version,execution_fence,execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AS here FROM workflow_streams WHERE workflow_id=$1 FOR UPDATE", [workflowId]);
      if (!stream.rows[0]?.version) throw new Error(`Workflow ${workflowId} not found.`);
      if (!stream.rows[0].here) return false;
      const fence=stream.rows[0].execution_fence;
      if(fence && !(fence.startsWith("remote:") && Number(fence.slice(7))<=this.now().getTime()) && !(fence.startsWith("local:") && Number(fence.slice(6))>this.now().getTime()))return false;
      if (stream.rows[0].book_id && (await db.query("SELECT 1 FROM book_deletion WHERE slug=$1", [stream.rows[0].book_id])).rowCount) return false;
      const now = this.now().getTime();
      const result = await db.query(
        `INSERT INTO workflow_leases (workflow_id, owner_id, lease_expires_at)
              VALUES ($1, $2, $3)
         ON CONFLICT (workflow_id) DO UPDATE
                SET owner_id = EXCLUDED.owner_id,
                    lease_expires_at = EXCLUDED.lease_expires_at
              WHERE workflow_leases.owner_id = EXCLUDED.owner_id
                 OR workflow_leases.lease_expires_at <= $4`,
        [workflowId, ownerId, now + leaseMs, now],
      );
      return result.rowCount === 1;
    });
  }

  async renewLease(workflowId: string, ownerId: string, leaseMs: number): Promise<boolean> {
    assertIdentifier(workflowId, "workflowId");
    assertIdentifier(ownerId, "ownerId");
    assertPositiveLease(leaseMs);
    const now = this.now().getTime();
    const result = await this.pool.query(
      `UPDATE workflow_leases SET lease_expires_at = $3
        WHERE workflow_id = $1 AND owner_id = $2 AND lease_expires_at > $4
          AND NOT EXISTS (SELECT 1 FROM workflow_streams WHERE workflow_id=$1 AND (status IN ('paused','cancelled') OR execution_fence='cached' OR (execution_fence LIKE 'local:%' AND substring(execution_fence from 7)::bigint <= $4)))`,
      [workflowId, ownerId, now + leaseMs, now],
    );
    return result.rowCount === 1;
  }

  async holdsLease(workflowId: string, ownerId: string): Promise<boolean> {
    assertIdentifier(workflowId, "workflowId");
    assertIdentifier(ownerId, "ownerId");
    const result = await this.pool.query<{ owner_id: string; lease_expires_at: string }>(
      "SELECT owner_id, lease_expires_at FROM workflow_leases WHERE workflow_id = $1",
      [workflowId],
    );
    const row = result.rows[0];
    // bigint 经 pg 驱动回来是字符串，必须转数字再比 —— 直接比会把
    // "1787983992657" > 1787983000000 变成字符串比较，结果时对时错。
    return row?.owner_id === ownerId && Number(row.lease_expires_at) > this.now().getTime();
  }

  async releaseLease(workflowId: string, ownerId: string): Promise<boolean> {
    assertIdentifier(workflowId, "workflowId");
    assertIdentifier(ownerId, "ownerId");
    const result = await this.pool.query(
      "DELETE FROM workflow_leases WHERE workflow_id = $1 AND owner_id = $2",
      [workflowId, ownerId],
    );
    return result.rowCount === 1;
  }

  /**
   * 释放某个 owner 持有的全部 lease（进程优雅退出时调）。
   *
   * 按 workflowId 逐个释放要求调用方记得自己持有哪些，而步骤间隙时那份记录
   * 是空的 —— 结果就是 lease 泄漏，重启后新进程要等自然过期才能接手。
   */
  async releaseOwnerLeases(ownerId: string): Promise<number> {
    assertIdentifier(ownerId, "ownerId");
    const result = await this.pool.query(
      "DELETE FROM workflow_leases WHERE owner_id = $1",
      [ownerId],
    );
    return result.rowCount ?? 0;
  }

  /** 连接池由调用方管理（可能被别处共用），这里不关它。 */
  async close(): Promise<void> {
    // no-op
  }

  private async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

function toEvent(row: EventRow): PersistedWorkflowEvent {
  const parsed: unknown = JSON.parse(row.data_json);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Workflow event ${row.event_id} has a non-object payload.`);
  }
  if (!isWorkflowEventType(row.type)) {
    throw new Error(`Workflow event ${row.event_id} has unsupported type ${row.type}.`);
  }
  assertTimestamp(row.occurred_at, `event ${row.event_id} occurredAt`);
  return {
    id: row.event_id,
    workflowId: row.workflow_id,
    sequence: row.sequence,
    type: row.type,
    occurredAt: row.occurred_at,
    data: parsed as Readonly<Record<string, unknown>>,
    causationId: row.causation_id,
    correlationId: row.correlation_id,
  };
}
