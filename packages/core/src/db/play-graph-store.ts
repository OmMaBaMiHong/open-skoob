/**
 * 单机游玩世界图的持久化（Postgres）。
 *
 * 替代「每个 run 一个 SQLite 文件」+ 一份 JSON 兜底 —— 同一张图两套实现迟早要漂，
 * 而且落在某台机器的目录里意味着玩家的世界跟着那台机器走。
 *
 * 整图一个 JSONB：这张图是一次游玩会话的**全部状态**，读写永远是整份
 * （reducer 在内存里改，边界上进出一次），拆表只会换来四次 join。
 */
import { queryStrict } from "./pool.js";

export interface PlayGraphSnapshotRow {
  readonly entities: ReadonlyArray<Record<string, unknown>>;
  readonly edges: ReadonlyArray<Record<string, unknown>>;
  readonly stateSlots: ReadonlyArray<Record<string, unknown>>;
  readonly events: ReadonlyArray<Record<string, unknown>>;
}

const EMPTY: PlayGraphSnapshotRow = { entities: [], edges: [], stateSlots: [], events: [] };

export async function readPlayGraph(
  worldId: string, runId: string,
): Promise<PlayGraphSnapshotRow> {
  const rows = await queryStrict<{ snapshot: PlayGraphSnapshotRow }>(
    "SELECT snapshot FROM play_graph WHERE world_id = $1 AND run_id = $2",
    [worldId, runId],
  );
  const s = rows[0]?.snapshot;
  // 存的是整份 JSONB，但字段缺失也别炸 —— 空图是合法开局。
  return s ? { ...EMPTY, ...s } : EMPTY;
}

export async function writePlayGraph(
  worldId: string, runId: string, snapshot: PlayGraphSnapshotRow,
): Promise<void> {
  await queryStrict(
    `INSERT INTO play_graph (world_id, run_id, snapshot, updated_at)
     VALUES ($1, $2, $3::jsonb, now())
     ON CONFLICT (world_id, run_id) DO UPDATE SET
       snapshot = EXCLUDED.snapshot, updated_at = now()`,
    [worldId, runId, JSON.stringify(snapshot)],
  );
}

/** 一个世界有哪些存档（列表页用）。 */
export async function listPlayRuns(worldId: string): Promise<ReadonlyArray<string>> {
  const rows = await queryStrict<{ run_id: string }>(
    "SELECT run_id FROM play_graph WHERE world_id = $1 ORDER BY updated_at DESC",
    [worldId],
  );
  return rows.map((r) => r.run_id);
}

export async function deletePlayGraph(worldId: string, runId: string): Promise<void> {
  await queryStrict(
    "DELETE FROM play_graph WHERE world_id = $1 AND run_id = $2", [worldId, runId],
  );
}
