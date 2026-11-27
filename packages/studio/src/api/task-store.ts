import { getPool } from "@skoob/core/db";
import { currentIdentity } from "./auth-context.js";
import { mkdir, readFile, unlink, writeFile } from "@skoob/core";
import { join } from "node:path";
import type { RequestedIntent } from "@skoob/core";

export type StudioTaskExecutionStatus = "running" | "processing" | "completed" | "error";

export interface StudioTaskExecution {
  readonly id: string;
  readonly tool: string;
  readonly agent?: string;
  readonly label: string;
  readonly status: StudioTaskExecutionStatus;
  readonly args?: Record<string, unknown>;
  readonly result?: string;
  readonly details?: unknown;
  readonly error?: string;
  readonly stages?: ReadonlyArray<{
    readonly label: string;
    readonly status: "pending" | "active" | "completed";
  }>;
  readonly logs?: ReadonlyArray<string>;
  readonly startedAt: number;
  readonly completedAt?: number;
}

export interface StudioTaskSnapshot {
  readonly version: 1;
  readonly sessionId: string;
  readonly requestedIntent: RequestedIntent;
  readonly execution: StudioTaskExecution;
  readonly updatedAt: number;
}

/**
 * 任务快照目录。放在数据目录下而不是代码目录里——后者在容器里可能只读，
 * 而且运行时产物混进 git 工作区会让 `git status` 一片红。详见 runtime-env.ts。
 */
const tasksDir = (projectRoot: string): string =>
  join(projectRoot, "tasks");
const writeQueues = new Map<string, Promise<void>>();

function taskFileName(sessionId: string): string {
  return `${encodeURIComponent(sessionId)}.json`;
}

export function studioTaskSnapshotPath(projectRoot: string, sessionId: string): string {
  return join(tasksDir(projectRoot), taskFileName(sessionId));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isExecutionStatus(value: unknown): value is StudioTaskExecutionStatus {
  return value === "running" || value === "processing" || value === "completed" || value === "error";
}

function parseStudioTaskSnapshot(value: unknown): StudioTaskSnapshot | null {
  if (!isRecord(value) || value.version !== 1) return null;
  if (typeof value.sessionId !== "string" || typeof value.requestedIntent !== "string") return null;
  if (typeof value.updatedAt !== "number") return null;
  if (!isRecord(value.execution)) return null;

  const execution = value.execution;
  if (
    typeof execution.id !== "string"
    || typeof execution.tool !== "string"
    || typeof execution.label !== "string"
    || !isExecutionStatus(execution.status)
    || typeof execution.startedAt !== "number"
  ) return null;
  if (execution.logs !== undefined && (!Array.isArray(execution.logs) || execution.logs.some((log) => typeof log !== "string"))) {
    return null;
  }

  return value as unknown as StudioTaskSnapshot;
}

export async function saveStudioTaskSnapshot(
  projectRoot: string,
  snapshot: StudioTaskSnapshot,
): Promise<void> {
  const pool = getPool();
  const owner = currentIdentity().userId;
  if (pool && owner) {
    await pool.query(`INSERT INTO studio_task_snapshots (user_id,session_id,snapshot,updated_at,expires_at)
      VALUES ($1,$2,$3,$4,now()+interval '2 minutes') ON CONFLICT(user_id,session_id) DO UPDATE
      SET snapshot=excluded.snapshot,updated_at=excluded.updated_at,expires_at=excluded.expires_at,
      cancel_requested=CASE WHEN studio_task_snapshots.snapshot->'execution'->>'id' = excluded.snapshot->'execution'->>'id' THEN studio_task_snapshots.cancel_requested ELSE false END
      WHERE studio_task_snapshots.updated_at <= excluded.updated_at`, [owner,snapshot.sessionId,snapshot,snapshot.updatedAt]);
    return;
  }
  const path = studioTaskSnapshotPath(projectRoot, snapshot.sessionId);
  const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
  const previous = writeQueues.get(path) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    await mkdir(tasksDir(projectRoot), { recursive: true });
    await writeFile(path, serialized, "utf-8");
  });
  writeQueues.set(path, next);
  try {
    await next;
  } finally {
    if (writeQueues.get(path) === next) writeQueues.delete(path);
  }
}

export async function loadStudioTaskSnapshot(
  projectRoot: string,
  sessionId: string,
): Promise<StudioTaskSnapshot | null> {
  const pool = getPool();
  const owner = currentIdentity().userId;
  if (pool && owner) {
    const result = await pool.query("SELECT snapshot FROM studio_task_snapshots WHERE user_id=$1 AND session_id=$2",[owner,sessionId]);
    return result.rows[0] ? parseStudioTaskSnapshot(result.rows[0].snapshot) : null;
  }
  const path = studioTaskSnapshotPath(projectRoot, sessionId);
  await writeQueues.get(path)?.catch(() => undefined);
  try {
    return parseStudioTaskSnapshot(JSON.parse(await readFile(path, "utf-8")));
  } catch {
    return null;
  }
}

export async function deleteStudioTaskSnapshot(projectRoot: string, sessionId: string): Promise<void> {
  const pool = getPool();
  const owner = currentIdentity().userId;
  if (pool && owner) await pool.query("DELETE FROM studio_task_snapshots WHERE user_id=$1 AND session_id=$2",[owner,sessionId]);
  const path = studioTaskSnapshotPath(projectRoot, sessionId);
  await writeQueues.get(path)?.catch(() => undefined);
  await unlink(path).catch(() => undefined);
}

export async function isStudioTaskAlive(sessionId: string): Promise<boolean> {
  const pool = getPool(), owner = currentIdentity().userId;
  if (!pool || !owner) return false;
  const result = await pool.query("SELECT 1 FROM studio_task_snapshots WHERE user_id=$1 AND session_id=$2 AND expires_at > now()",[owner,sessionId]);
  return !!result.rowCount;
}
export async function requestStudioTaskCancel(sessionId: string): Promise<boolean> {
  const pool = getPool(), owner = currentIdentity().userId;
  if (!pool || !owner) return false;
  const result = await pool.query("UPDATE studio_task_snapshots SET cancel_requested=true WHERE user_id=$1 AND session_id=$2 AND snapshot->'execution'->>'status' IN ('running','processing')",[owner,sessionId]);
  return !!result.rowCount;
}
const activeTasks = new Map<string, {owner:string; sessionId:string; controller:AbortController}>();
let heartbeat: ReturnType<typeof setInterval> | undefined;
let renewing = false;
/** One bounded batch per process; cancellation works when a different Web instance receives it. */
export function trackStudioTask(id: string, sessionId: string, controller: AbortController): () => void {
  const pool = getPool(), owner = currentIdentity().userId;
  if (!pool || !owner) return () => {};
  activeTasks.set(id,{owner,sessionId,controller});
  if (!heartbeat) {
    heartbeat = setInterval(() => {
      if (renewing) return;
      renewing = true;
      void pool.query("UPDATE studio_task_snapshots SET expires_at=now()+interval '2 minutes' WHERE snapshot->'execution'->>'id'=ANY($1::text[]) RETURNING snapshot->'execution'->>'id' AS id,cancel_requested",[[...activeTasks.keys()]])
        .then((result) => { for (const row of result.rows) if (row.cancel_requested) activeTasks.get(row.id)?.controller.abort(); })
        .catch(() => { for (const task of activeTasks.values()) task.controller.abort(new Error('任务租约无法续期')); })
        .finally(() => { renewing=false; });
    },3000);
    heartbeat.unref?.();
  }
  return () => { activeTasks.delete(id); if (!activeTasks.size && heartbeat) { clearInterval(heartbeat); heartbeat=undefined; } };
}
