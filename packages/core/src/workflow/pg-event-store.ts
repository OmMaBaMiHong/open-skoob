/**
 * 工作流事件存储（Postgres）—— 工作流的唯一事实来源。
 *
 * 事件流保存在 `workflow_events`，归一化当前态保存在 `workflow_streams`（轻量头字段）
 * 与 `workflow_steps`（单步状态行）。
 *
 * 彻底移除 `workflow_streams.snapshot_json` 整包多副本快照：
 * - `append()` 按本次新增事件做 O(1) 增量状态更新，不再全表重放历史事件或重写十几 MB 的 JSONB。
 * - `isStepActive()` / `stepSnapshot()` / `stepPlan()` / `readStepEvents()` 全部走主键或单步索引按需查询。
 * - 已确认的 `chapter_write` 步骤在状态行中仅保留轻量元信息，正文与审稿证据从各自的权威真相源按需读取。
 */
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { currentUserId } from "../llm/credential-port.js";
import { appendWorkbenchEvent, migrateWorkbenchEvents } from "../db/workbench-events.js";
import {
  parseEventString,
  parsePositiveEventInt,
  parseStepArtifacts,
  parseStepPlan,
  parseStepRecord,
  parseStepUsage,
  projectWorkflow,
  readWorkflowPlan,
  slimStepOutputForStorage,
  slimWorkflowSnapshot,
  tryReadWorkflowPlan,
} from "./projection.js";
import {
  AUTOMATIC_RETRY_LIMIT,
  automaticRetryDelaySeconds,
  countAutomaticWorkflowResumes,
  isTransientWorkflowError,
} from "./retry-policy.js";
import { modelSelectionEvents, type WorkflowExecutionModel } from "./execution-model.js";
import { mergeWorkflowUsage } from "./usage.js";
import type {
  ArtifactRef,
  PersistedWorkflowEvent,
  WorkflowEventInput,
  WorkflowEventType,
  WorkflowMode,
  WorkflowSnapshot,
  WorkflowStatus,
  WorkflowStepPlan,
  WorkflowStepSnapshot,
  WorkflowStepStatus,
  WorkflowUsage,
} from "./contracts.js";
import {
  assertIdentifier,
  assertPositiveLease,
  assertTimestamp,
  isWorkflowEventType,
  WorkflowVersionConflictError,
} from "./event-store-shared.js";

/** 明确错误、认不出的错误或自动重试用完后的 park 时长（秒）；默认 10 年，只等用户手动恢复。 */
const WORKFLOW_PARK_SECONDS = Math.max(
  automaticRetryDelaySeconds(AUTOMATIC_RETRY_LIMIT),
  Number(process.env.SKOOB_WORKFLOW_PARK_SECONDS ?? 315_360_000) || 315_360_000,
);

const ZERO_USAGE: WorkflowUsage = { tokens: 0, costUsd: 0 };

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

interface StreamLockRow {
  readonly version: number;
  readonly projection_version: number | null;
  readonly mode: string | null;
  readonly created_at: string | null;
  readonly status: string | null;
  readonly current_step_id: string | null;
  readonly usage_json: WorkflowUsage | null;
  readonly auto_resume_count: number | null;
  readonly book_id: string | null;
  readonly execution_fence: string | null;
  readonly here: boolean;
}

interface StreamHeaderRow {
  readonly workflow_id: string;
  readonly version: number;
  readonly projection_version: number | null;
  readonly mode: string | null;
  readonly created_at: string | null;
  readonly status: string | null;
  readonly current_step_id: string | null;
  readonly usage_json: WorkflowUsage | null;
}

type CurrentSnapshotRow = StreamHeaderRow & { readonly step: StepSnapshotRow | null };

interface StepSnapshotRow {
  readonly step_id: string;
  readonly type: string;
  readonly step_version: number;
  readonly status: string;
  readonly attempt: number;
  readonly started_at: string | null;
  readonly fingerprint: string | null;
  readonly source_digest: string | null;
  readonly artifacts_json: ReadonlyArray<ArtifactRef> | null;
  readonly output_json: Readonly<Record<string, unknown>> | null;
  readonly error: string | null;
  readonly review_feedback: string | null;
  readonly usage_json: WorkflowUsage | null;
}

interface MutableStreamHeader {
  mode: WorkflowMode | null;
  createdAt: string | null;
  status: WorkflowStatus | null;
  currentStepId: string | null;
  usage: WorkflowUsage;
  autoResumeCount: number;
  bookId: string | null;
}

export interface WorkflowPlanMetadata {
  readonly id: string;
  readonly mode: WorkflowMode;
  readonly steps: ReadonlyArray<Omit<WorkflowStepPlan, "input">>;
}

export interface WorkflowSnapshotOptions {
  readonly backfill?: boolean;
  readonly view?: "state" | "workbench" | "interaction" | "progress";
  /** A retry may refer to a step that was current when the user clicked. */
  readonly targetStepId?: string | null;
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

  /** 建表与归一化结构升级（幂等）。进程启动或测试初始化时调用。 */
  async migrate(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS workflow_streams (
        workflow_id   text PRIMARY KEY,
        version       integer NOT NULL CHECK (version >= 0),
        owner_user_id text
      );
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS owner_user_id text;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS mode text;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS created_at text;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS status text;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS current_step_id text;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS usage_json jsonb NOT NULL DEFAULT '{"tokens":0,"costUsd":0}'::jsonb;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS auto_resume_count integer NOT NULL DEFAULT 0;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS projection_version integer;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS book_id text;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS execution_fence text;
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS execution_host text NOT NULL DEFAULT 'shared';
      ALTER TABLE workflow_streams ALTER COLUMN execution_host SET DEFAULT coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared');
      ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS next_run_at timestamptz NOT NULL DEFAULT now();

      CREATE TABLE IF NOT EXISTS workflow_steps (
        id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        workflow_id     text NOT NULL REFERENCES workflow_streams(workflow_id) ON DELETE CASCADE,
        ordinal         integer NOT NULL,
        step_id         text NOT NULL,
        type            text NOT NULL,
        step_version    integer NOT NULL DEFAULT 1,
        requires_review boolean NOT NULL DEFAULT false,
        input_json      text NOT NULL DEFAULT '{}',
        status          text NOT NULL DEFAULT 'pending',
        attempt         integer NOT NULL DEFAULT 0,
        started_at      text,
        fingerprint     text,
        source_digest   text,
        artifacts_json  jsonb NOT NULL DEFAULT '[]'::jsonb,
        output_json     jsonb,
        error           text,
        review_feedback text,
        usage_json      jsonb NOT NULL DEFAULT '{"tokens":0,"costUsd":0}'::jsonb,
        UNIQUE (workflow_id, step_id)
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_steps_ordinal ON workflow_steps (workflow_id, ordinal);
      CREATE INDEX IF NOT EXISTS idx_workflow_steps_type ON workflow_steps (workflow_id, type);
      CREATE INDEX IF NOT EXISTS idx_workflow_steps_unfinished ON workflow_steps (workflow_id, ordinal)
        WHERE status NOT IN ('confirmed', 'cancelled');

      CREATE TABLE IF NOT EXISTS workflow_events (
        event_id       text PRIMARY KEY,
        workflow_id    text NOT NULL,
        sequence       integer NOT NULL CHECK (sequence > 0),
        type           text NOT NULL,
        occurred_at    text NOT NULL,
        data_json      text NOT NULL,
        step_id        text,
        causation_id   text,
        correlation_id text,
        UNIQUE (workflow_id, sequence)
      );
      ALTER TABLE workflow_events ADD COLUMN IF NOT EXISTS step_id text;
      CREATE INDEX IF NOT EXISTS idx_workflow_events_stream
        ON workflow_events (workflow_id, sequence);
      CREATE INDEX IF NOT EXISTS idx_workflow_events_step
        ON workflow_events (workflow_id, step_id, sequence DESC)
        WHERE step_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_workflow_events_correlation
        ON workflow_events (correlation_id) WHERE correlation_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS workflow_leases (
        workflow_id      text PRIMARY KEY REFERENCES workflow_streams(workflow_id),
        owner_id         text NOT NULL,
        lease_expires_at bigint NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_leases_owner
        ON workflow_leases (owner_id);

      CREATE INDEX IF NOT EXISTS workflow_streams_execution_due ON workflow_streams(execution_host, status, next_run_at);
      CREATE INDEX IF NOT EXISTS workflow_streams_due ON workflow_streams (status, next_run_at);
      CREATE INDEX IF NOT EXISTS workflow_streams_projected_mode_due ON workflow_streams (mode, status, next_run_at);
    `);
    await migrateWorkbenchEvents(this.pool);
    await this.backfillPendingProjections();
  }

  /**
   * 追加事件（乐观并发 + O(1) 增量状态更新）。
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
      await client.query(
        `INSERT INTO workflow_streams (workflow_id, version, owner_user_id) VALUES ($1, 0, $2)
         ON CONFLICT (workflow_id) DO UPDATE SET
           owner_user_id = COALESCE(workflow_streams.owner_user_id, EXCLUDED.owner_user_id)`,
        [workflowId, currentUserId()],
      );
      const current = await client.query<StreamLockRow>(
        `SELECT version, projection_version, mode, created_at, status, current_step_id, usage_json,
                auto_resume_count, book_id, execution_fence,
                execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AS here
           FROM workflow_streams
          WHERE workflow_id = $1
          FOR UPDATE`,
        [workflowId],
      );
      const row = current.rows[0];
      if (options?.currentHostOnly && !row?.here) return [];
      const actualVersion = row?.version ?? 0;
      const fence = row?.execution_fence;
      if (
        fence
        && fence !== "preparing"
        && !fence.startsWith("local:")
        && !(fence.startsWith("remote:") && Number(fence.slice(7)) <= this.now().getTime())
      ) {
        throw new Error("BOOK_EXECUTION_TRANSFERRED");
      }
      if (actualVersion !== expectedVersion) {
        throw new WorkflowVersionConflictError(workflowId, expectedVersion, actualVersion);
      }

      let header: MutableStreamHeader = {
        mode: (row?.mode as WorkflowMode | null) ?? null,
        createdAt: row?.created_at ?? null,
        status: (row?.status as WorkflowStatus | null) ?? null,
        currentStepId: row?.current_step_id ?? null,
        usage: row?.usage_json ?? ZERO_USAGE,
        autoResumeCount: row?.auto_resume_count ?? 0,
        bookId: row?.book_id ?? null,
      };

      if (expectedVersion > 0 && (row?.projection_version !== expectedVersion || !header.status)) {
        header = await ensureLegacyProjectedInTx(client, workflowId, header);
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
        const stepId = typeof event.data.stepId === "string" ? event.data.stepId : null;
        await client.query(
          `INSERT INTO workflow_events (
             event_id, workflow_id, sequence, type, occurred_at, data_json,
             step_id, causation_id, correlation_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            event.id, workflowId, event.sequence, event.type, event.occurredAt,
            JSON.stringify(event.data), stepId, event.causationId, event.correlationId,
          ],
        );
        events.push(event);
      }

      const newVersion = expectedVersion + inputs.length;
      let lastFailedError: string | undefined;
      for (const event of events) {
        const applied = await applyEventIncrementally(client, workflowId, header, event);
        if (applied.failedError !== undefined) lastFailedError = applied.failedError;
      }

      if (header.mode && header.status && header.createdAt) {
        let retrySeconds = 0;
        if (header.status === "failed") {
          let errorText = lastFailedError;
          if (errorText === undefined && header.currentStepId) {
            const errRow = await client.query<{ error: string | null }>(
              "SELECT error FROM workflow_steps WHERE workflow_id = $1 AND step_id = $2",
              [workflowId, header.currentStepId],
            );
            errorText = errRow.rows[0]?.error ?? undefined;
          }
          const autoRunnable = header.autoResumeCount < AUTOMATIC_RETRY_LIMIT
            && typeof errorText === "string"
            && isTransientWorkflowError(errorText);
          retrySeconds = autoRunnable ? automaticRetryDelaySeconds(header.autoResumeCount) : WORKFLOW_PARK_SECONDS;
        }
        const updated = await client.query(
          `UPDATE workflow_streams
              SET version = $2,
                  mode = $4,
                  created_at = $5,
                  status = $6,
                  current_step_id = $7,
                  usage_json = $8::jsonb,
                  auto_resume_count = $9,
                  book_id = $10,
                  next_run_at = now() + ($11 * interval '1 second'),
                  projection_version = $2
            WHERE workflow_id = $1 AND version = $3`,
          [
            workflowId,
            newVersion,
            expectedVersion,
            header.mode,
            header.createdAt,
            header.status,
            header.currentStepId,
            JSON.stringify(header.usage),
            header.autoResumeCount,
            header.bookId,
            retrySeconds,
          ],
        );
        if (updated.rowCount !== 1) {
          throw new WorkflowVersionConflictError(workflowId, expectedVersion, actualVersion);
        }
        const onlyUsage = events.length > 0 && events.every(event => event.type === "step.usage-recorded");
        if (header.bookId && !onlyUsage) {
          const isStartedOnly = events.some(event => event.type === "step.started")
            && events.every(event => event.type === "workflow.started" || event.type === "step.started")
            && header.status === "running" && Boolean(header.currentStepId);
          let startedProgress: Record<string, unknown> | undefined;
          if (isStartedOnly && header.currentStepId) {
            const stepRow = await client.query<{
              step_id: string; type: string; step_version: number; status: string;
              attempt: number; started_at: string | null; error: string | null;
              review_feedback: string | null; usage_json: WorkflowUsage | null;
            }>(
              `SELECT step_id, type, step_version, status, attempt, started_at, error, review_feedback, usage_json
                 FROM workflow_steps WHERE workflow_id = $1 AND step_id = $2`,
              [workflowId, header.currentStepId],
            );
            const row = stepRow.rows[0];
            if (row) {
              startedProgress = {
                workflowId,
                mode: header.mode,
                status: header.status,
                version: newVersion,
                createdAt: header.createdAt,
                currentStepId: header.currentStepId,
                usage: header.usage,
                steps: [{
                  id: row.step_id,
                  type: row.type,
                  version: row.step_version,
                  status: row.status,
                  attempt: row.attempt,
                  ...(row.started_at ? { startedAt: row.started_at } : {}),
                  artifacts: [],
                  ...(row.error ? { error: row.error } : {}),
                  ...(row.review_feedback ? { reviewFeedback: row.review_feedback } : {}),
                  usage: row.usage_json ?? { tokens: 0, costUsd: 0 },
                }],
              };
            }
          }
          await appendWorkbenchEvent(client, header.bookId, "creation-loop:advanced", {
            bookId: header.bookId,
            loopId: workflowId,
            status: header.status,
            currentStepId: header.currentStepId,
            version: newVersion,
            ...(startedProgress ? { transition: "started", progress: startedProgress } : {}),
          });
        }
      } else {
        const updated = await client.query(
          "UPDATE workflow_streams SET version = $2 WHERE workflow_id = $1 AND version = $3",
          [workflowId, newVersion, expectedVersion],
        );
        if (updated.rowCount !== 1) {
          throw new WorkflowVersionConflictError(workflowId, expectedVersion, actualVersion);
        }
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

  /** 按单步索引只读目标步骤自身的事件，避免扫描历史章节事件。 */
  async readStepEvents(
    workflowId: string,
    stepId: string,
  ): Promise<ReadonlyArray<PersistedWorkflowEvent>> {
    assertIdentifier(workflowId, "workflowId");
    assertIdentifier(stepId, "stepId");
    await this.ensureProjection(workflowId);
    const result = await this.pool.query<EventRow>(
      `SELECT event_id, workflow_id, sequence, type, occurred_at, data_json,
              causation_id, correlation_id
         FROM workflow_events
        WHERE workflow_id = $1 AND step_id = $2
        ORDER BY sequence`,
      [workflowId, stepId],
    );
    return result.rows.map(toEvent);
  }

  /** Read only the most recent choice, including a retry accepted before its worker started. */
  async readExecutionModel(workflowId: string): Promise<WorkflowExecutionModel | undefined> {
    const result = await this.pool.query<{ selection: WorkflowExecutionModel | null }>(
      `SELECT data_json::json->'executionModel' AS selection
         FROM workflow_events
        WHERE workflow_id = $1 AND (type = ANY($2::text[]) OR
              (type = 'workflow.resumed' AND data_json::json->>'source' = 'user'))
        ORDER BY sequence DESC LIMIT 1`,
      [workflowId, modelSelectionEvents],
    );
    const choice = result.rows[0]?.selection;
    if (choice && typeof choice.ownerId === "string" && choice.ownerId
      && typeof choice.service === "string" && choice.service && typeof choice.model === "string" && choice.model) return choice;
    return undefined;
  }

  /** 逆序取最近一条指定类型的流级事件（如 workflow.resumed）。 */
  async latestWorkflowEvent(
    workflowId: string,
    types: ReadonlyArray<WorkflowEventType>,
    source?: "user" | "automatic",
  ): Promise<PersistedWorkflowEvent | null> {
    assertIdentifier(workflowId, "workflowId");
    if (types.length === 0) return null;
    const result = await this.pool.query<EventRow>(
      `SELECT event_id, workflow_id, sequence, type, occurred_at, data_json,
              causation_id, correlation_id
         FROM workflow_events
        WHERE workflow_id = $1 AND type = ANY($2::text[])
          AND ($3::text IS NULL OR data_json::json->>'source' = $3)
        ORDER BY sequence DESC
        LIMIT 1`,
      [workflowId, types, source ?? null],
    );
    return result.rows[0] ? toEvent(result.rows[0]) : null;
  }

  async version(workflowId: string): Promise<number> {
    assertIdentifier(workflowId, "workflowId");
    const result = await this.pool.query<{ version: number }>(
      "SELECT version FROM workflow_streams WHERE workflow_id = $1",
      [workflowId],
    );
    return result.rows[0]?.version ?? 0;
  }

  /**
   * 轻量主键级活跃性断言：只查头状态与目标步骤的 status / attempt（~40 字节，零 JSONB 反序列化）。
   */
  async isStepActive(workflowId: string, stepId: string, attempt: number): Promise<boolean> {
    assertIdentifier(workflowId, "workflowId");
    assertIdentifier(stepId, "stepId");
    const result = await this.pool.query<{ ok: number }>(
      `SELECT 1 AS ok
         FROM workflow_streams s
         JOIN workflow_steps st ON st.workflow_id = s.workflow_id AND st.step_id = $2
        WHERE s.workflow_id = $1
          AND s.projection_version = s.version
          AND s.status = 'running'
          AND st.status = 'running'
          AND st.attempt = $3`,
      [workflowId, stepId, attempt],
    );
    return result.rowCount === 1;
  }

  /** 按需读取单个步骤的当前状态快照，不拉取其余步骤。 */
  async stepSnapshot(workflowId: string, stepId: string): Promise<WorkflowStepSnapshot | null> {
    assertIdentifier(workflowId, "workflowId");
    assertIdentifier(stepId, "stepId");
    await this.ensureProjection(workflowId);
    const result = await this.pool.query<StepSnapshotRow>(
      `SELECT step_id, type, step_version, status, attempt, started_at,
              fingerprint, source_digest, artifacts_json, output_json,
              error, review_feedback, usage_json
         FROM workflow_steps
        WHERE workflow_id = $1 AND step_id = $2`,
      [workflowId, stepId],
    );
    return result.rows[0] ? toStepSnapshot(result.rows[0]) : null;
  }

  /** Pick the first unfinished row in plan order, including its original input key order. */
  async nextExecution(workflowId: string, backfill = true): Promise<{
    status: WorkflowStatus; version: number;
    step: (WorkflowStepPlan & { status: WorkflowStepStatus; attempt: number; isLast: boolean }) | null;
  }> {
    const { rows: [row] } = await this.pool.query<{
      version: number; projection_version: number | null; status: WorkflowStatus | null;
      step: { id: string; type: string; version: number; input: string; requiresReview: boolean;
        status: WorkflowStepStatus; attempt: number; isLast: boolean } | null;
    }>(
      `SELECT s.version, s.projection_version, s.status, row_to_json(candidate) AS step
         FROM workflow_streams s
         LEFT JOIN LATERAL (
           SELECT st.step_id AS id, st.type, st.step_version AS version, st.input_json AS input,
                  st.requires_review AS "requiresReview", st.status, st.attempt,
                  st.ordinal = (SELECT ordinal FROM workflow_steps WHERE workflow_id=s.workflow_id
                                 ORDER BY ordinal DESC LIMIT 1) AS "isLast"
             FROM workflow_steps st
            WHERE st.workflow_id=s.workflow_id AND st.status NOT IN ('confirmed','cancelled')
              AND s.projection_version=s.version AND s.status IN ('queued','running','failed')
            ORDER BY st.ordinal LIMIT 1
         ) candidate ON true
        WHERE s.workflow_id=$1`, [workflowId],
    );
    if (!row || !row.version) throw new Error(`Workflow ${workflowId} not found.`);
    if (row.projection_version !== row.version || !row.status) {
      if (backfill && await this.backfillProjection(workflowId)) return this.nextExecution(workflowId, false);
      throw new Error(`Workflow ${workflowId} has no current projection.`);
    }
    return { status: row.status, version: row.version,
      step: row.step ? { ...row.step, input: JSON.parse(row.step.input) as WorkflowStepPlan["input"] } : null };
  }

  /** Fetch the plan that was bound when the writer step was created. */
  async confirmedWriterPlan(workflowId: string, planId: string) {
    const { rows } = await this.pool.query<{ id: string; output: Readonly<Record<string, unknown>>; intent: Readonly<Record<string, unknown>> | null }>(
      `SELECT step_id AS id, output_json - 'catalog' - 'volumePlan' AS output,
              (SELECT output_json FROM workflow_steps
                WHERE workflow_id=$1 AND step_id='intent' AND status='confirmed') AS intent
         FROM workflow_steps
        WHERE workflow_id=$1 AND step_id=$2 AND type='chapter_plan' AND status='confirmed' AND output_json IS NOT NULL`,
      [workflowId, planId],
    );
    return rows[0] ? { ...rows[0], type: "chapter_plan", status: "confirmed" as const } : null;
  }

  async confirmedMaterial(workflowId: string, stepId: string) {
    const { rows } = await this.pool.query<{ id: string; type: string; status: "confirmed"; output: Readonly<Record<string, unknown>> }>(
      `SELECT step_id AS id, type, status, output_json AS output FROM workflow_steps
        WHERE workflow_id=$1 AND step_id=$2 AND status='confirmed' AND output_json IS NOT NULL
          AND type NOT IN ('chapter_write','anchor')`, [workflowId, stepId],
    );
    return rows[0] ?? null;
  }

  async lastStepId(workflowId: string) {
    const { rows } = await this.pool.query<{ step_id: string }>(
      "SELECT step_id FROM workflow_steps WHERE workflow_id=$1 ORDER BY ordinal DESC LIMIT 1", [workflowId],
    );
    return rows[0]?.step_id;
  }

  async confirmedMaterialIds(workflowId: string, type?: string, projected?: Readonly<Record<string, string>>) {
    const { rows } = await this.pool.query<{ step_id: string }>(
      `SELECT step_id FROM workflow_steps WHERE workflow_id=$1 AND status='confirmed'
          AND type NOT IN ('chapter_write','anchor') AND ($2::text IS NULL OR type=$2)
          AND output_json IS NOT NULL
          AND ($3::jsonb ->> step_id) IS DISTINCT FROM (step_version::text || ':' || attempt::text)
          ORDER BY ordinal`, [workflowId, type ?? null, projected ? JSON.stringify(projected) : null],
    );
    return rows.map(row => row.step_id);
  }

  async continuationSteps(workflowId: string, stepIds: readonly string[]) {
    const { rows } = await this.pool.query<{ id: string; status: WorkflowStepStatus }>(
      `SELECT step_id AS id, status FROM workflow_steps
        WHERE workflow_id=$1 AND step_id=ANY($2::text[]) ORDER BY ordinal`, [workflowId, stepIds],
    );
    return rows;
  }

  /** 读取工作流计划骨架（不含 input_json），用于推进顺序、审阅门与重做判定。 */
  async planMetadata(workflowId: string, options?: { readonly backfill?: boolean }): Promise<WorkflowPlanMetadata | null> {
    assertIdentifier(workflowId, "workflowId");
    if (options?.backfill !== false) await this.ensureProjection(workflowId);
    const header = await this.pool.query<Pick<StreamHeaderRow, "mode" | "version" | "projection_version" | "status">>(
      "SELECT mode, version, projection_version, status FROM workflow_streams WHERE workflow_id = $1",
      [workflowId],
    );
    const stream = header.rows[0];
    if (!stream || stream.version <= 0) return null;
    if (stream.projection_version !== stream.version || !stream.mode || !stream.status) {
      if (options?.backfill === false) return null;
      const events = await this.read(workflowId);
      if (!tryReadWorkflowPlan(events[0]?.data.plan, workflowId)) return null;
      const plan = readWorkflowPlan(events);
      return {
        id: plan.id,
        mode: plan.mode,
        steps: plan.steps.map(({ id, type, version, requiresReview }) => ({ id, type, version, requiresReview })),
      };
    }
    const steps = await this.pool.query<{ step_id: string; type: string; step_version: number; requires_review: boolean }>(
      `SELECT step_id, type, step_version, requires_review
         FROM workflow_steps
        WHERE workflow_id = $1
        ORDER BY ordinal`,
      [workflowId],
    );
    return {
      id: workflowId,
      mode: stream.mode as WorkflowMode,
      steps: steps.rows.map((r) => ({
        id: r.step_id,
        type: r.type,
        version: r.step_version,
        requiresReview: r.requires_review,
      })),
    };
  }

  /** 按需读取单个步骤的完整计划定义（含 input_json 原始键序）。 */
  async stepPlan(workflowId: string, stepId: string, options?: { readonly backfill?: boolean }): Promise<WorkflowStepPlan | null> {
    assertIdentifier(workflowId, "workflowId");
    assertIdentifier(stepId, "stepId");
    if (options?.backfill !== false) await this.ensureProjection(workflowId);
    const result = await this.pool.query<{
      step_id: string;
      type: string;
      step_version: number;
      requires_review: boolean;
      input_json: string | Readonly<Record<string, unknown>> | null;
    }>(
      `SELECT step_id, type, step_version, requires_review, input_json
         FROM workflow_steps
        WHERE workflow_id = $1 AND step_id = $2`,
      [workflowId, stepId],
    );
    const row = result.rows[0];
    if (!row) return null;
    const parsedInput = typeof row.input_json === "string"
      ? (JSON.parse(row.input_json) as Readonly<Record<string, unknown>>)
      : (row.input_json ?? {});
    return {
      id: row.step_id,
      type: row.type,
      version: row.step_version,
      requiresReview: row.requires_review,
      input: parsedInput,
    };
  }

  /** 按需读取已确认步骤的产出（可按类型筛选或排除 chapter_write / anchor 等无需全量加载的步骤类型）。 */
  async confirmedStepOutputs(
    workflowId: string,
    options?: { readonly excludeTypes?: ReadonlyArray<string>; readonly onlyTypes?: ReadonlyArray<string> },
  ): Promise<ReadonlyArray<{ id: string; type: string; status: WorkflowStepStatus; output: Readonly<Record<string, unknown>> }>> {
    assertIdentifier(workflowId, "workflowId");
    await this.ensureProjection(workflowId);
    const exclude = options?.excludeTypes?.length ? [...options.excludeTypes] : null;
    const only = options?.onlyTypes?.length ? [...options.onlyTypes] : null;
    const result = await this.pool.query<{
      step_id: string;
      type: string;
      status: string;
      output_json: Readonly<Record<string, unknown>>;
    }>(
      `SELECT step_id, type, status, output_json
         FROM workflow_steps
        WHERE workflow_id = $1
          AND status = 'confirmed'
          AND output_json IS NOT NULL
          AND ($2::text[] IS NULL OR NOT (type = ANY($2::text[])))
          AND ($3::text[] IS NULL OR type = ANY($3::text[]))
        ORDER BY ordinal`,
      [workflowId, exclude, only],
    );
    return result.rows.map((r) => ({
      id: r.step_id,
      type: r.type,
      status: r.status as WorkflowStepStatus,
      output: r.output_json,
    }));
  }

  async automaticResumeCount(workflowId: string, options?: { readonly backfill?: boolean }): Promise<number> {
    assertIdentifier(workflowId, "workflowId");
    if (options?.backfill !== false) await this.ensureProjection(workflowId);
    const result = await this.pool.query<{ count: number }>(
      "SELECT COALESCE(auto_resume_count, 0)::integer AS count FROM workflow_streams WHERE workflow_id = $1",
      [workflowId],
    );
    return result.rows[0]?.count ?? 0;
  }

  async snapshot(workflowId: string, options?: WorkflowSnapshotOptions): Promise<WorkflowSnapshot | null> {
    assertIdentifier(workflowId, "workflowId");
    const rows = await this.readSnapshotRows(workflowId, options);
    const header = rows[0];
    if (!header || header.version <= 0) return null;

    if (header.projection_version !== header.version || !header.mode || !header.status || !header.created_at) {
      if (options?.backfill !== false && await this.backfillProjection(workflowId)) {
        return this.snapshot(workflowId, { ...options, backfill: false });
      }
      const events = await this.read(workflowId);
      return tryReadWorkflowPlan(events[0]?.data.plan, workflowId)
        ? workflowSnapshotView(slimWorkflowSnapshot(projectWorkflow(events)), options)
        : null;
    }
    return {
      workflowId: header.workflow_id,
      mode: header.mode as WorkflowMode,
      createdAt: header.created_at,
      version: header.version,
      status: header.status as WorkflowStatus,
      usage: header.usage_json ?? ZERO_USAGE,
      currentStepId: header.current_step_id,
      steps: rows.flatMap(({ step }) => step ? [toStepSnapshot(step)] : []),
    };
  }

  private async readSnapshotRows(workflowId: string, options?: WorkflowSnapshotOptions): Promise<ReadonlyArray<CurrentSnapshotRow>> {
    const result = await this.pool.query<CurrentSnapshotRow>(
      `SELECT s.workflow_id, s.version, s.projection_version, s.mode, s.created_at,
              s.status, s.current_step_id, s.usage_json, row_to_json(st) AS step
         FROM workflow_streams s
         LEFT JOIN LATERAL (
           SELECT step_id
             FROM workflow_steps
            WHERE workflow_id = s.workflow_id AND type = 'chapter_plan' AND $2::text = 'workbench'
            ORDER BY (status = 'confirmed'), CASE WHEN status = 'confirmed' THEN -ordinal ELSE ordinal END
            LIMIT 1
         ) displayed_plan ON true
         LEFT JOIN LATERAL (
           SELECT ordinal, step_id, type, step_version, status, attempt, started_at, fingerprint,
                  source_digest, error, review_feedback, usage_json,
                  CASE WHEN $2::text IN ('state', 'interaction') THEN NULL ELSE artifacts_json END AS artifacts_json,
                  CASE
                    WHEN $2::text = 'state' OR ($2 = 'progress' AND status NOT IN ('confirmed','awaiting_review')) THEN NULL
                    WHEN $2::text = 'interaction' THEN
                      CASE WHEN step_id = s.current_step_id AND status = 'awaiting_review' AND output_json IS NOT NULL THEN
                        jsonb_build_object('pendingEffects', output_json->'pendingEffects',
                                           'agentSync', jsonb_build_object('ok', output_json#>'{agentSync,ok}'))
                      END
                    WHEN $2::text = 'workbench' AND type = 'chapter_plan' THEN
                      CASE WHEN step_id IN (s.current_step_id, displayed_plan.step_id) THEN output_json - 'catalog' END
                    ELSE output_json
                  END AS output_json
             FROM workflow_steps
            WHERE workflow_id = s.workflow_id AND s.projection_version = s.version AND s.status IS NOT NULL
              AND (COALESCE($2::text, '') NOT IN ('interaction','progress') OR step_id IN (s.current_step_id, $3::text))
         ) st ON true
        WHERE s.workflow_id = $1
        ORDER BY st.ordinal`,
      [workflowId, options?.view ?? null, options?.targetStepId ?? null],
    );
    return result.rows;
  }

  private async ensureProjection(workflowId: string): Promise<void> {
    const result = await this.pool.query(
      `SELECT 1 FROM workflow_streams
        WHERE workflow_id = $1 AND version > 0 AND projection_version IS DISTINCT FROM version`,
      [workflowId],
    );
    if (result.rowCount) await this.backfillProjection(workflowId);
  }

  /** Rebuild current state from the existing event log once, under the same lock as append. */
  async backfillProjection(workflowId: string): Promise<boolean> {
    assertIdentifier(workflowId, "workflowId");
    return this.transaction(async (client) => {
      const stream = (await client.query<Omit<StreamHeaderRow, "workflow_id" | "current_step_id" | "usage_json">>(
        `SELECT version, projection_version, mode, status, created_at FROM workflow_streams WHERE workflow_id = $1 FOR UPDATE`,
        [workflowId],
      )).rows[0];
      if (!stream || stream.version <= 0) return false;
      if (stream.projection_version === stream.version && stream.mode && stream.status && stream.created_at) return true;
      return syncWorkflowProjectionFromEvents(client, workflowId, await readProjectionEvents(client, workflowId));
    });
  }

  /** Startup upgrades existing streams one at a time, before the workers start polling. */
  async backfillPendingProjections(): Promise<number> {
    const result = await this.pool.query<{ workflow_id: string }>(
      `SELECT workflow_id FROM workflow_streams
        WHERE version > 0 AND (projection_version IS DISTINCT FROM version OR status IS NULL OR mode IS NULL)
        ORDER BY version, workflow_id`,
    );
    let rebuilt = 0;
    for (const { workflow_id } of result.rows) {
      if (await this.backfillProjection(workflow_id)) rebuilt++;
    }
    return rebuilt;
  }

  async listRunnableWorkflowIds(mode?: string): Promise<ReadonlyArray<string>> {
    const result = await this.pool.query<{ workflow_id: string }>(
      `SELECT workflow_id
         FROM workflow_streams s
        WHERE execution_host = coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared')
          AND (
            execution_fence IS NULL
            OR (execution_fence LIKE 'remote:%' AND substring(execution_fence from 8)::bigint <= $1)
            OR (execution_fence LIKE 'local:%' AND substring(execution_fence from 7)::bigint > $1)
          )
          AND (status IS NULL OR status IN ('queued','running','failed'))
          ${mode ? "AND mode = $2" : ""}
          AND next_run_at <= now()
          AND NOT EXISTS (
            SELECT 1 FROM workflow_leases l
             WHERE l.workflow_id = s.workflow_id AND l.lease_expires_at > $1
          )
        ORDER BY next_run_at, workflow_id
        LIMIT 1000`,
      mode ? [this.now().getTime(), mode] : [this.now().getTime()],
    );
    return result.rows.map((row) => row.workflow_id);
  }

  async listWorkflowIds(): Promise<ReadonlyArray<string>> {
    const result = await this.pool.query<{ workflow_id: string }>(
      "SELECT workflow_id FROM workflow_streams ORDER BY workflow_id",
    );
    return result.rows.map((row) => row.workflow_id);
  }

  async bindExecutionHost(workflowId: string): Promise<boolean> {
    return this.transaction(async (db) => {
      const found = await db.query<{ here: boolean }>(
        `SELECT execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AS here
           FROM workflow_streams WHERE workflow_id=$1 FOR UPDATE`,
        [workflowId],
      );
      if (!found.rows[0]) throw new Error(`Workflow ${workflowId} not found.`);
      if (found.rows[0].here) return true;
      if ((await db.query("SELECT 1 FROM workflow_leases WHERE workflow_id=$1 AND lease_expires_at>$2", [workflowId, this.now().getTime()])).rowCount) return false;
      await db.query(`UPDATE workflow_streams SET execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') WHERE workflow_id=$1`, [workflowId]);
      await db.query(`UPDATE book SET execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') WHERE slug=(SELECT book_id FROM workflow_streams WHERE workflow_id=$1)`, [workflowId]);
      return true;
    });
  }

  async claim(workflowId: string, ownerId: string, leaseMs: number): Promise<boolean> {
    assertIdentifier(workflowId, "workflowId");
    assertIdentifier(ownerId, "ownerId");
    assertPositiveLease(leaseMs);
    return this.transaction(async (db) => {
      const stream = await db.query<{ book_id: string | null; version: number; execution_fence: string | null; here: boolean }>(
        "SELECT book_id,version,execution_fence,execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AS here FROM workflow_streams WHERE workflow_id=$1 FOR UPDATE",
        [workflowId],
      );
      if (!stream.rows[0]?.version) throw new Error(`Workflow ${workflowId} not found.`);
      if (!stream.rows[0].here) return false;
      const fence = stream.rows[0].execution_fence;
      if (fence && !(fence.startsWith("remote:") && Number(fence.slice(7)) <= this.now().getTime()) && !(fence.startsWith("local:") && Number(fence.slice(6)) > this.now().getTime())) return false;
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

  async releaseOwnerLeases(ownerId: string): Promise<number> {
    assertIdentifier(ownerId, "ownerId");
    const result = await this.pool.query(
      "DELETE FROM workflow_leases WHERE owner_id = $1",
      [ownerId],
    );
    return result.rowCount ?? 0;
  }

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

export function workflowSnapshotView(snapshot: WorkflowSnapshot, options?: WorkflowSnapshotOptions): WorkflowSnapshot {
  const view = options?.view;
  if (!view) return snapshot;
  if (view === "progress") {
    return { ...snapshot, steps: snapshot.steps
      .filter(step => step.id === snapshot.currentStepId || step.id === options?.targetStepId)
      .map(step => step.status === "confirmed" || step.status === "awaiting_review" ? step : { ...step, output: null }) };
  }
  if (view === "interaction") {
    return {
      ...snapshot,
      steps: snapshot.steps.filter((step) => step.id === snapshot.currentStepId || step.id === options?.targetStepId)
        .map((step) => {
          const output = step.id === snapshot.currentStepId && step.status === "awaiting_review" ? step.output : null;
          return { ...step, artifacts: [], output: output ? {
            pendingEffects: output.pendingEffects ?? null,
            agentSync: { ok: (output.agentSync as { ok?: unknown } | undefined)?.ok ?? null },
          } : null };
        }),
    };
  }
  const plans = snapshot.steps.filter((step) => step.type === "chapter_plan");
  const displayedPlan = plans.find((step) => step.status !== "confirmed") ?? plans.at(-1);
  return {
    ...snapshot,
    steps: snapshot.steps.map((step) => {
      if (view === "state") return { ...step, output: null, artifacts: [] };
      if (step.type !== "chapter_plan" || !step.output) return step;
      if (step.id !== snapshot.currentStepId && step.id !== displayedPlan?.id) return { ...step, output: null };
      const { catalog: _catalog, ...output } = step.output;
      return { ...step, output };
    }),
  };
}

/** 从完整事件同步归一化状态，用于工作区导入和历史工作流升级。 */
export async function syncWorkflowProjectionFromEvents(
  client: PoolClient,
  workflowId: string,
  events: ReadonlyArray<PersistedWorkflowEvent>,
): Promise<boolean> {
  if (!events.length) return false;
  const initialPlan = tryReadWorkflowPlan(events[0]?.data.plan, workflowId);
  if (!initialPlan) return false;

  const fullPlan = readWorkflowPlan(events);
  const snapshot = slimWorkflowSnapshot(projectWorkflow(events));
  const resumes = countAutomaticWorkflowResumes(events);
  const bookId = fullPlan.mode === "write" && typeof fullPlan.steps[0]?.input?.bookId === "string"
    ? fullPlan.steps[0].input.bookId
    : null;

  await client.query(
    `UPDATE workflow_events e
        SET step_id = indexed.step_id
       FROM unnest($2::integer[], $3::text[]) AS indexed(sequence, step_id)
      WHERE e.workflow_id = $1 AND e.sequence = indexed.sequence
        AND e.step_id IS DISTINCT FROM indexed.step_id`,
    [workflowId, events.map((event) => event.sequence), events.map((event) =>
      typeof event.data.stepId === "string" ? event.data.stepId : null)],
  );

  await client.query("DELETE FROM workflow_steps WHERE workflow_id = $1", [workflowId]);
  const planById = new Map(fullPlan.steps.map((s) => [s.id, s]));
  await insertStepRows(
    client,
    workflowId,
    snapshot.steps.map((step, ordinal) => {
      const planStep = planById.get(step.id);
      const rawInput = planStep?.input ?? {};
      return {
        ordinal,
        stepId: step.id,
        type: step.type,
        stepVersion: step.version,
        requiresReview: planStep?.requiresReview ?? false,
        input: rawInput,
        status: step.status,
        attempt: step.attempt,
        startedAt: step.startedAt ?? null,
        fingerprint: step.fingerprint,
        sourceDigest: step.sourceDigest,
        artifacts: step.artifacts,
        output: slimStepOutputForStorage(step.type, step.status, step.output),
        error: step.error,
        reviewFeedback: step.reviewFeedback,
        usage: step.usage,
      };
    }),
  );

  await client.query(
    `UPDATE workflow_streams
        SET mode = $2,
            created_at = $3,
            status = CASE WHEN status = 'cancelled' THEN status ELSE $4 END,
            current_step_id = $5,
            usage_json = $6::jsonb,
            auto_resume_count = $7,
            book_id = COALESCE(book_id, $8),
            projection_version = $9
      WHERE workflow_id = $1`,
    [
      workflowId,
      snapshot.mode,
      snapshot.createdAt,
      snapshot.status,
      snapshot.currentStepId,
      JSON.stringify(snapshot.usage ?? ZERO_USAGE),
      resumes,
      bookId,
      snapshot.version,
    ],
  );
  return true;
}

async function ensureLegacyProjectedInTx(
  client: PoolClient,
  workflowId: string,
  fallback: MutableStreamHeader,
): Promise<MutableStreamHeader> {
  const events = await readProjectionEvents(client, workflowId);
  if (!(await syncWorkflowProjectionFromEvents(client, workflowId, events))) {
    return fallback;
  }
  const refreshed = await client.query<{
    mode: string | null;
    created_at: string | null;
    status: string | null;
    current_step_id: string | null;
    usage_json: WorkflowUsage | null;
    auto_resume_count: number | null;
    book_id: string | null;
  }>(
    `SELECT mode, created_at, status, current_step_id, usage_json, auto_resume_count, book_id
       FROM workflow_streams WHERE workflow_id = $1`,
    [workflowId],
  );
  const r = refreshed.rows[0];
  if (!r) return fallback;
  return {
    mode: (r.mode as WorkflowMode | null) ?? null,
    createdAt: r.created_at ?? null,
    status: (r.status as WorkflowStatus | null) ?? null,
    currentStepId: r.current_step_id ?? null,
    usage: r.usage_json ?? ZERO_USAGE,
    autoResumeCount: r.auto_resume_count ?? 0,
    bookId: r.book_id ?? null,
  };
}

async function readProjectionEvents(client: PoolClient, workflowId: string): Promise<ReadonlyArray<PersistedWorkflowEvent>> {
  const rows = await client.query<EventRow>(
    `SELECT event_id, workflow_id, sequence, type, occurred_at, data_json, causation_id, correlation_id
       FROM workflow_events WHERE workflow_id = $1 ORDER BY sequence`,
    [workflowId],
  );
  return rows.rows.map(toEvent);
}

async function applyEventIncrementally(
  client: PoolClient,
  workflowId: string,
  header: MutableStreamHeader,
  event: PersistedWorkflowEvent,
): Promise<{ failedError?: string }> {
  if (event.type === "workflow.created") {
    if (event.sequence !== 1) {
      throw new Error("workflow.created may only appear once at sequence 1.");
    }
    const plan = tryReadWorkflowPlan(event.data.plan, workflowId);
    if (!plan) return {};
    header.mode = plan.mode;
    header.createdAt = event.occurredAt;
    header.status = "queued";
    header.currentStepId = null;
    header.usage = ZERO_USAGE;
    header.autoResumeCount = 0;
    header.bookId = plan.mode === "write" && typeof plan.steps[0]?.input?.bookId === "string"
      ? plan.steps[0].input.bookId
      : header.bookId;

    await client.query("DELETE FROM workflow_steps WHERE workflow_id = $1", [workflowId]);
    await insertStepRows(
      client,
      workflowId,
      plan.steps.map((step, ordinal) => ({
        ordinal,
        stepId: step.id,
        type: step.type,
        stepVersion: step.version,
        requiresReview: step.requiresReview,
        input: step.input,
        status: "pending",
        attempt: 0,
        startedAt: null,
        fingerprint: null,
        sourceDigest: null,
        artifacts: [],
        output: null,
        error: null,
        reviewFeedback: null,
        usage: ZERO_USAGE,
      })),
    );
    return {};
  }

  if (!header.mode) return {};

  const stepId = typeof event.data.stepId === "string" ? event.data.stepId : null;
  switch (event.type) {
    case "workflow.started":
    case "workflow.resumed": {
      header.status = "running";
      if (event.type === "workflow.resumed") {
        header.autoResumeCount = event.data.source === "user" ? 0 : header.autoResumeCount + 1;
      }
      if (typeof event.data.insertedStepId === "string") {
        header.currentStepId = event.data.insertedStepId;
        break;
      }
      if (event.type === "workflow.started") {
        header.currentStepId = null;
      } else if (!header.currentStepId) {
        const next = await client.query<{ step_id: string }>(
          `SELECT step_id FROM workflow_steps
            WHERE workflow_id = $1 AND status NOT IN ('confirmed', 'cancelled')
            ORDER BY ordinal LIMIT 1`,
          [workflowId],
        );
        header.currentStepId = next.rows[0]?.step_id ?? null;
      }
      const resetIds = Array.isArray(event.data.resetStepIds)
        ? event.data.resetStepIds.filter((id): id is string => typeof id === "string")
        : null;
      await client.query(
        `UPDATE workflow_steps
            SET status = 'pending', error = NULL, output_json = NULL, artifacts_json = '[]'::jsonb
          WHERE workflow_id = $1
            AND status IN ('paused', 'rejected', 'stale', 'failed')
            AND ($2::text[] IS NULL OR step_id = ANY($2::text[]))`,
        [workflowId, resetIds],
      );
      break;
    }
    case "workflow.paused": {
      header.status = "paused";
      if (stepId) header.currentStepId = stepId;
      if (header.currentStepId) {
        await updateExistingStep(client, workflowId, header.currentStepId, "SET status = 'paused'");
      }
      break;
    }
    case "workflow.cancelled": {
      header.status = "cancelled";
      if (header.currentStepId) {
        await updateExistingStep(client, workflowId, header.currentStepId, "SET status = 'cancelled'");
      }
      header.currentStepId = null;
      break;
    }
    case "workflow.succeeded": {
      header.status = "succeeded";
      header.currentStepId = null;
      break;
    }
    case "workflow.chapter-plans-linked": {
      if (event.data.importedPlan) {
        const imported = parseStepPlan(event.data.importedPlan, 0);
        const source = parseStepRecord(imported.input.restoredStep, "restoredStep", event.id);
        await applyEventIncrementally(client, workflowId, header, { ...event, type: "workflow.steps-inserted",
          data: { beforeStepId: event.data.beforeStepId, steps: [imported] } });
        await updateExistingStep(client, workflowId, imported.id, "SET status='confirmed', output_json=$3::jsonb", [JSON.stringify(source.output)]);
      }
      const links = parseStepRecord(event.data.links, "chapter plan links", event.id);
      await client.query(`UPDATE workflow_steps s SET input_json = jsonb_set(s.input_json::jsonb, '{chapterPlanStepId}', to_jsonb(link.value))::text
        FROM jsonb_each_text($2::jsonb) link WHERE s.workflow_id=$1 AND s.step_id=link.key`, [workflowId, JSON.stringify(links)]);
      break;
    }
    case "workflow.steps-inserted": {
      const beforeStepId = parseEventString(event.data.beforeStepId, "beforeStepId", event.id);
      if (!Array.isArray(event.data.steps) || event.data.steps.length === 0) {
        throw new Error(`Workflow event ${event.id} has invalid inserted steps.`);
      }
      const steps = event.data.steps.map((step, index) => parseStepPlan(step, index));
      const seen = new Set<string>();
      for (const step of steps) {
        if (seen.has(step.id)) throw new Error(`Workflow event ${event.id} inserts duplicate step ${step.id}.`);
        seen.add(step.id);
      }
      const dupCheck = await client.query<{ step_id: string }>(
        "SELECT step_id FROM workflow_steps WHERE workflow_id = $1 AND step_id = ANY($2::text[]) LIMIT 1",
        [workflowId, [...seen]],
      );
      if (dupCheck.rows[0]) {
        throw new Error(`Workflow event ${event.id} inserts duplicate step ${dupCheck.rows[0].step_id}.`);
      }
      const anchor = await client.query<{ ordinal: number }>(
        "SELECT ordinal FROM workflow_steps WHERE workflow_id = $1 AND step_id = $2",
        [workflowId, beforeStepId],
      );
      const anchorOrdinal = anchor.rows[0]?.ordinal;
      if (anchorOrdinal === undefined) {
        throw new Error(`Workflow event ${event.id} references unknown insertion anchor ${beforeStepId}.`);
      }
      await client.query(
        "UPDATE workflow_steps SET ordinal = ordinal + $3 WHERE workflow_id = $1 AND ordinal >= $2",
        [workflowId, anchorOrdinal, steps.length],
      );
      await insertStepRows(
        client,
        workflowId,
        steps.map((step, idx) => ({
          ordinal: anchorOrdinal + idx,
          stepId: step.id,
          type: step.type,
          stepVersion: step.version,
          requiresReview: step.requiresReview,
          input: step.input,
          status: "pending",
          attempt: 0,
          startedAt: null,
          fingerprint: null,
          sourceDigest: null,
          artifacts: [],
          output: null,
          error: null,
          reviewFeedback: null,
          usage: ZERO_USAGE,
        })),
      );
      break;
    }
    case "step.started": {
      if (!stepId) throw malformedEvent(event);
      const attempt = parsePositiveEventInt(event.data.attempt, "attempt", event.id);
      const fingerprint = parseEventString(event.data.fingerprint, "fingerprint", event.id);
      header.currentStepId = stepId;
      header.status = "running";
      await updateExistingStep(
        client,
        workflowId,
        stepId,
        `SET status = 'running',
             attempt = $3,
             started_at = $4,
             fingerprint = $5,
             source_digest = NULL,
             artifacts_json = '[]'::jsonb,
             output_json = NULL,
             error = NULL,
             review_feedback = NULL`,
        [attempt, event.occurredAt, fingerprint],
      );
      break;
    }
    case "step.output-written": {
      if (!stepId) throw malformedEvent(event);
      const artifacts = parseStepArtifacts(event.data.artifacts, event.id);
      const output = parseStepRecord(event.data.output, "output", event.id);
      const usage = parseStepUsage(event.data.usage, event.id);
      header.usage = mergeWorkflowUsage(header.usage, usage);
      const prior = await client.query<{ usage_json: WorkflowUsage | null }>(
        "SELECT usage_json FROM workflow_steps WHERE workflow_id = $1 AND step_id = $2",
        [workflowId, stepId],
      );
      if (!prior.rows[0]) throw new Error(`Workflow event references unknown step ${stepId}.`);
      const mergedStepUsage = mergeWorkflowUsage(prior.rows[0].usage_json ?? ZERO_USAGE, usage);
      await client.query(
        `UPDATE workflow_steps
            SET status = 'completed',
                artifacts_json = $3::jsonb,
                output_json = $4::jsonb,
                usage_json = $5::jsonb
          WHERE workflow_id = $1 AND step_id = $2`,
        [workflowId, stepId, JSON.stringify(artifacts), JSON.stringify(output), JSON.stringify(mergedStepUsage)],
      );
      break;
    }
    case "step.usage-recorded": {
      if (!stepId) throw malformedEvent(event);
      const usage = parseStepUsage(event.data.usage, event.id);
      header.usage = mergeWorkflowUsage(header.usage, usage);
      const prior = await client.query<{ usage_json: WorkflowUsage | null }>(
        "SELECT usage_json FROM workflow_steps WHERE workflow_id = $1 AND step_id = $2",
        [workflowId, stepId],
      );
      if (!prior.rows[0]) throw new Error(`Workflow event references unknown step ${stepId}.`);
      const mergedStepUsage = mergeWorkflowUsage(prior.rows[0].usage_json ?? ZERO_USAGE, usage);
      await client.query(
        "UPDATE workflow_steps SET usage_json = $3::jsonb WHERE workflow_id = $1 AND step_id = $2",
        [workflowId, stepId, JSON.stringify(mergedStepUsage)],
      );
      break;
    }
    case "step.awaiting-review": {
      if (!stepId) throw malformedEvent(event);
      header.status = "awaiting_review";
      header.currentStepId = stepId;
      await updateExistingStep(client, workflowId, stepId, "SET status = 'awaiting_review'");
      break;
    }
    case "step.confirmed": {
      if (!stepId) throw malformedEvent(event);
      header.status = "running";
      header.currentStepId = null;
      header.autoResumeCount = 0;
      await updateExistingStep(
        client,
        workflowId,
        stepId,
        `SET status = 'confirmed',
             output_json = CASE
               WHEN type = 'chapter_write' AND output_json IS NOT NULL
                 THEN output_json - 'content' - 'reviewEvidence' - 'relations'
               ELSE output_json
             END`,
      );
      break;
    }
    case "step.revised": {
      if (!stepId) throw malformedEvent(event);
      const sourceDigest = parseEventString(event.data.sourceDigest, "sourceDigest", event.id);
      await updateExistingStep(client, workflowId, stepId, "SET source_digest = $3", [sourceDigest]);
      break;
    }
    case "step.stale": {
      if (!stepId) throw malformedEvent(event);
      await updateExistingStep(
        client,
        workflowId,
        stepId,
        "SET status = 'stale', output_json = NULL, artifacts_json = '[]'::jsonb",
      );
      break;
    }
    case "step.rejected": {
      if (!stepId) throw malformedEvent(event);
      header.status = "paused";
      header.currentStepId = stepId;
      const feedback = typeof event.data.feedback === "string" ? event.data.feedback : null;
      await updateExistingStep(client, workflowId, stepId, "SET status = 'rejected', review_feedback = $3", [feedback]);
      break;
    }
    case "step.failed": {
      if (!stepId) throw malformedEvent(event);
      const error = parseEventString(event.data.error, "error", event.id);
      header.status = "failed";
      header.currentStepId = stepId;
      await updateExistingStep(client, workflowId, stepId, "SET status = 'failed', error = $3", [error]);
      return { failedError: error };
    }
  }
  return {};
}

interface StepRowInsert {
  readonly ordinal: number;
  readonly stepId: string;
  readonly type: string;
  readonly stepVersion: number;
  readonly requiresReview: boolean;
  readonly input: Readonly<Record<string, unknown>>;
  readonly status: WorkflowStepStatus;
  readonly attempt: number;
  readonly startedAt: string | null;
  readonly fingerprint: string | null;
  readonly sourceDigest: string | null;
  readonly artifacts: ReadonlyArray<ArtifactRef>;
  readonly output: Readonly<Record<string, unknown>> | null;
  readonly error: string | null;
  readonly reviewFeedback: string | null;
  readonly usage: WorkflowUsage;
}

async function insertStepRows(
  client: PoolClient,
  workflowId: string,
  rows: ReadonlyArray<StepRowInsert>,
): Promise<void> {
  const BATCH_SIZE = 200;
  for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
    const slice = rows.slice(offset, offset + BATCH_SIZE);
    const params: unknown[] = [];
    const values = slice.map((r, i) => {
      const base = i * 17;
      params.push(
        workflowId,
        r.ordinal,
        r.stepId,
        r.type,
        r.stepVersion,
        r.requiresReview,
        JSON.stringify(r.input),
        r.status,
        r.attempt,
        r.startedAt,
        r.fingerprint,
        r.sourceDigest,
        JSON.stringify(r.artifacts),
        r.output === null ? null : JSON.stringify(r.output),
        r.error,
        r.reviewFeedback,
        JSON.stringify(r.usage),
      );
      return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13}::jsonb,$${base + 14}::jsonb,$${base + 15},$${base + 16},$${base + 17}::jsonb)`;
    });
    await client.query(
      `INSERT INTO workflow_steps (
         workflow_id, ordinal, step_id, type, step_version, requires_review, input_json,
         status, attempt, started_at, fingerprint, source_digest, artifacts_json,
         output_json, error, review_feedback, usage_json
       ) VALUES ${values.join(",")}`,
      params,
    );
  }
}

async function updateExistingStep(
  client: PoolClient,
  workflowId: string,
  stepId: string,
  setClause: string,
  extraParams: ReadonlyArray<unknown> = [],
): Promise<void> {
  const result = await client.query(
    `UPDATE workflow_steps ${setClause} WHERE workflow_id = $1 AND step_id = $2`,
    [workflowId, stepId, ...extraParams],
  );
  if (result.rowCount !== 1) {
    throw new Error(`Workflow event references unknown step ${stepId}.`);
  }
}

function malformedEvent(event: PersistedWorkflowEvent): Error {
  return new Error(`Workflow event ${event.id} (${event.type}) is missing stepId.`);
}

function toStepSnapshot(row: StepSnapshotRow): WorkflowStepSnapshot {
  return {
    id: row.step_id,
    type: row.type,
    version: row.step_version,
    status: row.status as WorkflowStepStatus,
    attempt: row.attempt,
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    fingerprint: row.fingerprint,
    sourceDigest: row.source_digest,
    artifacts: row.artifacts_json ?? [],
    output: row.output_json ?? null,
    error: row.error,
    reviewFeedback: row.review_feedback,
    usage: row.usage_json ?? ZERO_USAGE,
  };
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
