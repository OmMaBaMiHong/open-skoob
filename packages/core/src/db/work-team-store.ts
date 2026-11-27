import { randomUUID } from "node:crypto";
import { Client, type ClientConfig, type Pool, type PoolClient } from "pg";
import type {
  WorkTeam, WorkTeamTask, WorkTeamMessage, EnsureWorkTeamInput,
  CreateWorkTeamTaskInput, FinishWorkTeamTaskInput, AppendWorkTeamMessageInput,
} from "../agent/work-team.js";

type Queryable = Pick<Pool, "query">;
interface DispatchConnection {
  query(sql: string, values?: unknown[]): Promise<unknown>;
  end(): Promise<void>;
}
async function connectDispatch(config: ClientConfig): Promise<DispatchConnection> {
  const db = new Client(config);
  // A disconnected lock session must surface through its queries, not an unhandled EventEmitter error.
  db.on("error", () => undefined);
  try { await db.connect(); return db; }
  catch (error) { await db.end().catch(() => undefined); throw error; }
}
type Timestamp = Date | string;
type TeamRow = {
  slug: string; owner_id: string; session_id: string; title: string; objective: string;
  binding: WorkTeam["binding"]; members: WorkTeam["members"]; created_at: Timestamp; updated_at: Timestamp;
};
type TaskRow = {
  slug: string; owner_id: string; team_slug: string; agent_uid: string; instruction: string;
  request_key: string; status: WorkTeamTask["status"]; child_session_id: string | null;
  child_run_id: string | null; summary: string; result: unknown; artifacts: unknown[]; context: unknown;
  created_at: Timestamp; updated_at: Timestamp;
};
type MessageRow = {
  slug: string; owner_id: string; team_slug: string; task_slug: string | null; agent_uid: string | null;
  kind: WorkTeamMessage["kind"]; content: string; metadata: unknown; created_at: Timestamp;
};
const TEAM_COLUMNS = "slug,owner_id,session_id,title,objective,binding,members,created_at,updated_at";
const TASK_COLUMNS = "slug,owner_id,team_slug,agent_uid,instruction,request_key,status,child_session_id,child_run_id,summary,result,artifacts,context,created_at,updated_at";
const MESSAGE_COLUMNS = "slug,owner_id,team_slug,task_slug,agent_uid,kind,content,metadata,created_at";
const iso = (value: Timestamp) => value instanceof Date ? value.toISOString() : new Date(value).toISOString();
const teamFromRow = (row: TeamRow): WorkTeam => ({
  id: row.slug, ownerId: row.owner_id, sessionId: row.session_id, title: row.title, objective: row.objective,
  binding: row.binding, members: row.members, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
});
const taskFromRow = (row: TaskRow): WorkTeamTask => ({
  id: row.slug, ownerId: row.owner_id, teamId: row.team_slug, agentUid: row.agent_uid,
  instruction: row.instruction, requestKey: row.request_key, status: row.status,
  childSessionId: row.child_session_id, childRunId: row.child_run_id, summary: row.summary,
  result: row.result, artifacts: row.artifacts, context: row.context,
  createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
});
const messageFromRow = (row: MessageRow): WorkTeamMessage => ({
  id: row.slug, ownerId: row.owner_id, teamId: row.team_slug, taskId: row.task_slug,
  agentUid: row.agent_uid, kind: row.kind, content: row.content, metadata: row.metadata, createdAt: iso(row.created_at),
});

export class WorkTeamStoreError extends Error {
  constructor(readonly code: "TEAM_NOT_FOUND" | "TASK_NOT_FOUND" | "TASK_SESSION_CONFLICT") {
    super(code === "TEAM_NOT_FOUND" ? "工作团队不存在或不属于当前用户。"
      : code === "TASK_SESSION_CONFLICT" ? "团队任务已关联另一个原执行会话，请恢复该会话。" : "团队任务不存在或不属于当前用户。");
    this.name = "WorkTeamStoreError";
  }
}

/** Business collaboration facts only; execution remains in the original Agent task/session runtime. */
export class WorkTeamStore {
  constructor(private readonly pool: Pool, private readonly dispatchConnection = connectDispatch) {}

  /** Serialize only input lookup/submission and receipt binding, never the child model execution.
   * A short-lived independent connection avoids occupying the General pool while its callback writes,
   * including when that pool has max=1. Database/search-path/timeout settings remain the original ones. */
  async withTaskDispatch<T>(ownerId: string, id: string, execute: () => Promise<T>): Promise<T> {
    const db = await this.dispatchConnection({ ...this.pool.options });
    const key = JSON.stringify(["agent-work-team-dispatch", ownerId, id]);
    let locked = false;
    try {
      await db.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [key]);
      locked = true;
      return await execute();
    } finally {
      try { if (locked) await db.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [key]); }
      finally { await db.end(); }
    }
  }

  async ensureTeam(ownerId: string, input: EnsureWorkTeamInput): Promise<WorkTeam> {
    const { rows } = await this.pool.query<TeamRow>(`INSERT INTO agent_work_team
      (slug,owner_id,session_id,title,objective,binding,members) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)
      ON CONFLICT(owner_id,session_id) DO UPDATE SET title=EXCLUDED.title,objective=EXCLUDED.objective,
        members=EXCLUDED.members,binding=CASE WHEN $8::boolean THEN EXCLUDED.binding ELSE agent_work_team.binding END,
        updated_at=now() RETURNING ${TEAM_COLUMNS}`,
    [randomUUID(), ownerId, input.sessionId, input.title, input.objective,
      input.binding == null ? null : JSON.stringify(input.binding), JSON.stringify(input.members), input.binding !== undefined]);
    return teamFromRow(rows[0]!);
  }

  async readTeam(ownerId: string, id: string): Promise<WorkTeam | null> {
    const { rows } = await this.pool.query<TeamRow>(`SELECT ${TEAM_COLUMNS} FROM agent_work_team WHERE owner_id=$1 AND slug=$2`, [ownerId, id]);
    return rows[0] ? teamFromRow(rows[0]) : null;
  }

  async listTeams(ownerId: string, sessionId?: string): Promise<WorkTeam[]> {
    const { rows } = await this.pool.query<TeamRow>(`SELECT ${TEAM_COLUMNS} FROM agent_work_team WHERE owner_id=$1
      ${sessionId === undefined ? "" : "AND session_id=$2"} ORDER BY updated_at DESC,id DESC`, sessionId === undefined ? [ownerId] : [ownerId, sessionId]);
    return rows.map(teamFromRow);
  }

  async createTask(ownerId: string, input: CreateWorkTeamTaskInput): Promise<WorkTeamTask> {
    return this.transaction(async db => {
      const existing = await db.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM agent_work_team_task WHERE owner_id=$1 AND request_key=$2`, [ownerId, input.requestKey]);
      if (existing.rows[0]) return taskFromRow(existing.rows[0]);
      await this.requireTeam(db, ownerId, input.teamId);
      const inserted = await db.query<TaskRow>(`INSERT INTO agent_work_team_task
        (slug,owner_id,team_slug,agent_uid,instruction,request_key,context) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)
        ON CONFLICT(owner_id,request_key) DO NOTHING RETURNING ${TASK_COLUMNS}`,
      [randomUUID(), ownerId, input.teamId, input.agentUid, input.instruction, input.requestKey, JSON.stringify(input.context ?? null)]);
      if (inserted.rows[0]) return taskFromRow(inserted.rows[0]);
      const prior = await db.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM agent_work_team_task WHERE owner_id=$1 AND request_key=$2`, [ownerId, input.requestKey]);
      if (!prior.rows[0]) throw new WorkTeamStoreError("TASK_NOT_FOUND");
      return taskFromRow(prior.rows[0]);
    });
  }

  async startTask(ownerId: string, id: string, input: { childSessionId: string; childRunId: string }): Promise<WorkTeamTask> {
    const { rows } = await this.pool.query<TaskRow>(`UPDATE agent_work_team_task SET status='running',child_session_id=$3,
      child_run_id=$4,updated_at=now() WHERE owner_id=$1 AND slug=$2 AND status='queued'
      AND (child_session_id IS NULL OR child_session_id=$3) RETURNING ${TASK_COLUMNS}`,
    [ownerId, id, input.childSessionId, input.childRunId]);
    if (rows[0]) return taskFromRow(rows[0]);
    const prior = await this.readTask(ownerId, id);
    if (!prior) throw new WorkTeamStoreError("TASK_NOT_FOUND");
    if (prior.status === "queued" && prior.childSessionId && prior.childSessionId !== input.childSessionId) throw new WorkTeamStoreError("TASK_SESSION_CONFLICT");
    return prior;
  }

  /** Publish the original session before its input becomes visible to the General worker. */
  async prepareTaskSession(ownerId: string, id: string, childSessionId: string): Promise<WorkTeamTask> {
    return this.transaction(async db => {
      const { rows } = await db.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM agent_work_team_task WHERE owner_id=$1 AND slug=$2 FOR UPDATE`, [ownerId, id]);
      const prior = rows[0];
      if (!prior) throw new WorkTeamStoreError("TASK_NOT_FOUND");
      if (prior.child_session_id && prior.child_session_id !== childSessionId) throw new WorkTeamStoreError("TASK_SESSION_CONFLICT");
      if (prior.status !== "queued" || prior.child_session_id) return taskFromRow(prior);
      const updated = await db.query<TaskRow>(`UPDATE agent_work_team_task SET child_session_id=$3,updated_at=now()
        WHERE owner_id=$1 AND slug=$2 RETURNING ${TASK_COLUMNS}`, [ownerId, id, childSessionId]);
      return taskFromRow(updated.rows[0]!);
    });
  }

  /** A completed attempt is immutable; continuation creates another task referencing the prior one. */
  async finishTask(ownerId: string, id: string, input: FinishWorkTeamTaskInput): Promise<WorkTeamTask> {
    return this.transaction(async db => {
      const { rows } = await db.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM agent_work_team_task WHERE owner_id=$1 AND slug=$2 FOR UPDATE`, [ownerId, id]);
      const prior = rows[0];
      if (!prior) throw new WorkTeamStoreError("TASK_NOT_FOUND");
      if (prior.status !== "queued" && prior.status !== "running") return taskFromRow(prior);
      const updated = await db.query<TaskRow>(`UPDATE agent_work_team_task SET status=$3,summary=$4,result=$5::jsonb,
        artifacts=$6::jsonb,updated_at=now() WHERE owner_id=$1 AND slug=$2 RETURNING ${TASK_COLUMNS}`,
      [ownerId, id, input.status, input.summary, JSON.stringify(input.result ?? null), JSON.stringify(input.artifacts)]);
      await this.insertMessage(db, ownerId, { teamId: prior.team_slug, taskId: prior.slug, agentUid: prior.agent_uid,
        kind: "report", content: input.summary, metadata: { status: input.status, result: input.result ?? null, artifacts: input.artifacts,
          childSessionId: prior.child_session_id, childRunId: prior.child_run_id } });
      return taskFromRow(updated.rows[0]!);
    });
  }

  async readTask(ownerId: string, id: string): Promise<WorkTeamTask | null> {
    const { rows } = await this.pool.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM agent_work_team_task WHERE owner_id=$1 AND slug=$2`, [ownerId, id]);
    return rows[0] ? taskFromRow(rows[0]) : null;
  }

  async listTasks(ownerId: string, teamId: string): Promise<WorkTeamTask[]> {
    const { rows } = await this.pool.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM agent_work_team_task WHERE owner_id=$1 AND team_slug=$2 ORDER BY id`, [ownerId, teamId]);
    return rows.map(taskFromRow);
  }

  async listMessages(ownerId: string, teamId: string): Promise<WorkTeamMessage[]> {
    const { rows } = await this.pool.query<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM agent_work_team_message WHERE owner_id=$1 AND team_slug=$2 ORDER BY id`, [ownerId, teamId]);
    return rows.map(messageFromRow);
  }

  async appendMessage(ownerId: string, input: AppendWorkTeamMessageInput): Promise<WorkTeamMessage> {
    return this.transaction(async db => {
      await this.requireTeam(db, ownerId, input.teamId);
      if (input.taskId != null) {
        const { rows } = await db.query("SELECT slug FROM agent_work_team_task WHERE owner_id=$1 AND slug=$2 AND team_slug=$3", [ownerId, input.taskId, input.teamId]);
        if (!rows[0]) throw new WorkTeamStoreError("TASK_NOT_FOUND");
      }
      return this.insertMessage(db, ownerId, input);
    });
  }

  /** Internal recovery scan across owners; every returned task carries its persisted owner. */
  async pendingTasks(): Promise<WorkTeamTask[]> {
    const { rows } = await this.pool.query<TaskRow>(`SELECT ${TASK_COLUMNS} FROM agent_work_team_task WHERE status IN ('queued','running') ORDER BY id`);
    return rows.map(taskFromRow);
  }

  private async requireTeam(db: Queryable, ownerId: string, id: string): Promise<void> {
    const { rows } = await db.query("SELECT slug FROM agent_work_team WHERE owner_id=$1 AND slug=$2", [ownerId, id]);
    if (!rows[0]) throw new WorkTeamStoreError("TEAM_NOT_FOUND");
  }

  private async insertMessage(db: Queryable, ownerId: string, input: AppendWorkTeamMessageInput): Promise<WorkTeamMessage> {
    const { rows } = await db.query<MessageRow>(`INSERT INTO agent_work_team_message
      (slug,owner_id,team_slug,task_slug,agent_uid,kind,content,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING ${MESSAGE_COLUMNS}`,
    [randomUUID(), ownerId, input.teamId, input.taskId ?? null, input.agentUid ?? null, input.kind, input.content, JSON.stringify(input.metadata ?? {})]);
    await db.query("UPDATE agent_work_team SET updated_at=now() WHERE owner_id=$1 AND slug=$2", [ownerId, input.teamId]);
    return messageFromRow(rows[0]!);
  }

  private async transaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const value = await work(db);
      await db.query("COMMIT");
      return value;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { db.release(); }
  }
}
