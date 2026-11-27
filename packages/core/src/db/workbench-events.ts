import type { Pool, PoolClient } from "pg";
import { embeddedNotify, isEmbeddedDatabase } from "./local-database.js";

export const WORKBENCH_EVENTS_DDL = `
  CREATE TABLE IF NOT EXISTS workbench_streams (book_id text PRIMARY KEY, version bigint NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS workbench_events (
    book_id text NOT NULL, sequence bigint NOT NULL, event text NOT NULL,
    data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (book_id, sequence)
  );
  CREATE INDEX IF NOT EXISTS workbench_events_created ON workbench_events (created_at);
`;
export async function migrateWorkbenchEvents(pool: Pool): Promise<void> { await pool.query(WORKBENCH_EVENTS_DDL); }
export interface WorkbenchEvent { sequence: number; event: string; data: Record<string, unknown> }

/** Caller owns the transaction: outbox and state become visible together. */
export async function appendWorkbenchEvent(client: PoolClient, bookId: string, event: string, data: unknown): Promise<number> {
  const version = await client.query<{ version: string }>(
    `INSERT INTO workbench_streams (book_id, version) VALUES ($1, 1)
     ON CONFLICT (book_id) DO UPDATE SET version = workbench_streams.version + 1 RETURNING version`, [bookId],
  );
  const sequence = Number(version.rows[0]!.version);
  await client.query("INSERT INTO workbench_events (book_id, sequence, event, data) VALUES ($1,$2,$3,$4::jsonb)", [bookId, sequence, event, JSON.stringify(data)]);
  if (sequence % 100 === 0) {
    await client.query("DELETE FROM workbench_events WHERE book_id=$1 AND sequence <= $2", [bookId, sequence-1000]);
  }
  await client.query("SELECT pg_notify('skoob_workbench', $1)", [bookId]);
  if (isEmbeddedDatabase()) embeddedNotify("skoob_workbench", bookId);
  return sequence;
}
export async function readWorkbenchEvents(pool: Pool, bookId: string, after: number, limit = 100): Promise<WorkbenchEvent[]> {
  const result = await pool.query<{ sequence: string; event: string; data: Record<string, unknown> }>(
    "SELECT sequence, event, data FROM workbench_events WHERE book_id = $1 AND sequence > $2 ORDER BY sequence LIMIT $3", [bookId, after, Math.min(500, Math.max(1, limit))],
  );
  return result.rows.map((row) => ({ ...row, sequence: Number(row.sequence) }));
}
export async function workbenchCursor(pool: Pool, bookId: string): Promise<number> {
  const result = await pool.query<{ version: string }>("SELECT version FROM workbench_streams WHERE book_id = $1", [bookId]);
  return Number(result.rows[0]?.version ?? 0);
}
