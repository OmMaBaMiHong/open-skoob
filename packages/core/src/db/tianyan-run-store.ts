/**
 * 天衍仿真运行 —— 事实进库，工作区在临时目录。
 *
 * ── 分界线在哪 ──
 *
 * 要**留**的东西进库：谁跑的、跑到哪、轨迹、导演事件、世界导引。
 * 跑起来**要用**的东西留在临时目录：每个平台一个 SQLite、画像中间产物。
 * 前者是业务事实，换台机器要还在；后者跑完就没用了。
 *
 * ── 为什么必须有 owner ──
 *
 * 原来运行目录没有归属字段，于是「最近一次推演」是把 runs 目录整个扫一遍
 * 按 mtime 挑最新——B 用户的仪表盘会显示 A 用户的推演结果，而代码看起来
 * 只是在「取最新」。
 */
import { query } from "./pool.js";

export interface TianyanRunRow {
  readonly runId: string;
  readonly ownerUserId: string | null;
  readonly bookId: string;
  readonly status: "pending" | "running" | "completed" | "failed" | "cancelled";
  readonly stage: string;
  readonly runState: Record<string, unknown> | null;
  readonly trajectory: Record<string, unknown> | null;
  readonly directorEvents: unknown[] | null;
  readonly guidance: string;
  readonly updatedAt: string;
}

interface Row {
  run_id: string; owner_user_id: string | null; book_id: string;
  status: TianyanRunRow["status"]; stage: string;
  run_state: Record<string, unknown> | null;
  trajectory: Record<string, unknown> | null;
  director_events: unknown[] | null;
  guidance: string; updated_at: Date | string;
}

function toRow(r: Row): TianyanRunRow {
  return {
    runId: r.run_id, ownerUserId: r.owner_user_id, bookId: r.book_id,
    status: r.status, stage: r.stage,
    runState: r.run_state, trajectory: r.trajectory,
    directorEvents: r.director_events, guidance: r.guidance,
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

const COLUMNS = `run_id, owner_user_id, book_id, status, stage,
                 run_state, trajectory, director_events, guidance, updated_at`;

/** 开一次运行。重复调用只更新可变字段，不换主人。 */
export async function beginTianyanRun(input: {
  readonly runId: string;
  readonly ownerUserId: string | null;
  readonly bookId?: string;
  readonly stage?: string;
}): Promise<void> {
  await query(
    `INSERT INTO tianyan_run (run_id, owner_user_id, book_id, stage, status)
     VALUES ($1, $2, $3, $4, 'running')
     ON CONFLICT (run_id) DO UPDATE SET
       book_id = COALESCE(NULLIF(EXCLUDED.book_id, ''), tianyan_run.book_id),
       stage = COALESCE(NULLIF(EXCLUDED.stage, ''), tianyan_run.stage),
       -- 主人认定一次就不改：后续推进的可能是没有身份的后台任务。
       owner_user_id = COALESCE(tianyan_run.owner_user_id, EXCLUDED.owner_user_id),
       status = 'running',
       updated_at = now()`,
    [input.runId, input.ownerUserId, input.bookId ?? "", input.stage ?? ""],
  );
}

/** 存产物。传 undefined 的字段保持原样——进度与轨迹是分两次写进来的。 */
export async function saveTianyanRun(input: {
  readonly runId: string;
  readonly status?: TianyanRunRow["status"];
  readonly runState?: Record<string, unknown>;
  readonly trajectory?: Record<string, unknown>;
  readonly directorEvents?: unknown[];
  readonly guidance?: string;
}): Promise<void> {
  await query(
    `UPDATE tianyan_run SET
       status = COALESCE($2, status),
       run_state = COALESCE($3::jsonb, run_state),
       trajectory = COALESCE($4::jsonb, trajectory),
       director_events = COALESCE($5::jsonb, director_events),
       guidance = COALESCE($6, guidance),
       updated_at = now()
     WHERE run_id = $1`,
    [
      input.runId,
      input.status ?? null,
      input.runState === undefined ? null : JSON.stringify(input.runState),
      input.trajectory === undefined ? null : JSON.stringify(input.trajectory),
      input.directorEvents === undefined ? null : JSON.stringify(input.directorEvents),
      input.guidance ?? null,
    ],
  );
}

export async function readTianyanRun(runId: string): Promise<TianyanRunRow | null> {
  const rows = await query<Row>(`SELECT ${COLUMNS} FROM tianyan_run WHERE run_id = $1`, [runId]);
  return rows[0] ? toRow(rows[0]) : null;
}

/**
 * 这本书 / 这个人最近一次推演。
 *
 * 替代「扫 runs 目录按 mtime 挑最新」——那个实现没有归属概念，
 * 挑出来的可能是别人的运行。
 */
export async function latestTianyanRun(input: {
  readonly userId: string | null;
  readonly bookId?: string;
}): Promise<TianyanRunRow | null> {
  const conditions = ["trajectory IS NOT NULL"];
  const params: unknown[] = [];
  if (input.bookId) {
    params.push(input.bookId);
    conditions.push(`book_id = $${params.length}`);
  }
  if (input.userId) {
    params.push(input.userId);
    conditions.push(`(owner_user_id IS NULL OR owner_user_id = $${params.length})`);
  } else {
    conditions.push("owner_user_id IS NULL");
  }
  const rows = await query<Row>(
    `SELECT ${COLUMNS} FROM tianyan_run
      WHERE ${conditions.join(" AND ")}
      ORDER BY updated_at DESC LIMIT 1`,
    params,
  );
  return rows[0] ? toRow(rows[0]) : null;
}

/** 列这个人能看的运行。 */
export async function listTianyanRuns(input: {
  readonly userId: string | null;
  readonly bookId?: string;
  readonly limit?: number;
}): Promise<ReadonlyArray<TianyanRunRow>> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (input.bookId) {
    params.push(input.bookId);
    conditions.push(`book_id = $${params.length}`);
  }
  if (input.userId) {
    params.push(input.userId);
    conditions.push(`(owner_user_id IS NULL OR owner_user_id = $${params.length})`);
  } else {
    conditions.push("owner_user_id IS NULL");
  }
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const rows = await query<Row>(
    `SELECT ${COLUMNS} FROM tianyan_run
      ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
      ORDER BY updated_at DESC LIMIT ${limit}`,
    params,
  );
  return rows.map(toRow);
}

/** 没主人的（后台工厂跑的）人人可读；有主人的只有主人能读。 */
export async function canReadTianyanRun(runId: string, userId: string | null): Promise<boolean> {
  const rows = await query<{ owner_user_id: string | null }>(
    `SELECT owner_user_id FROM tianyan_run WHERE run_id = $1`, [runId],
  );
  if (rows.length === 0) return true;   // 还没登记：按新运行处理
  const owner = rows[0]!.owner_user_id;
  return owner === null || owner === userId;
}
