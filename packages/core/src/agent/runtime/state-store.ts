import type { Pool } from "pg";

/**
 * Single-row JSONB state store for native pi-agent-core runtime sessions:
 * chapter drafts, step receipts and session compaction.
 */
export interface RuntimeStateStore {
  read<T>(scope: string): Promise<T | null>;
  write<T>(scope: string, state: T): Promise<void>;
  exists(scope: string): Promise<boolean>;
  close(): Promise<void>;
}

export class PostgresRuntimeStateStore implements RuntimeStateStore {
  constructor(private readonly pool: Pool) {}

  async read<T>(scope: string): Promise<T | null> {
    const { rows } = await this.pool.query<{ state: T }>(
      "SELECT state FROM agent_runtime_state WHERE scope=$1",
      [scope],
    );
    return rows[0]?.state ?? null;
  }

  async write<T>(scope: string, state: T): Promise<void> {
    await this.pool.query(
      `INSERT INTO agent_runtime_state(scope, state, updated_at)
       VALUES($1, $2::jsonb, now())
       ON CONFLICT(scope) DO UPDATE SET state=EXCLUDED.state, updated_at=now()`,
      [scope, JSON.stringify(state)],
    );
  }

  async exists(scope: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      "SELECT 1 FROM agent_runtime_state WHERE scope=$1",
      [scope],
    );
    return Boolean(rowCount);
  }

  async close(): Promise<void> {
    // Pool is shared by the host; closing a store handle is a no-op.
  }
}

export class MemoryRuntimeStateStore implements RuntimeStateStore {
  private readonly store = new Map<string, string>();

  async read<T>(scope: string): Promise<T | null> {
    const raw = this.store.get(scope);
    return raw === undefined ? null : JSON.parse(raw) as T;
  }

  async write<T>(scope: string, state: T): Promise<void> {
    this.store.set(scope, JSON.stringify(state));
  }

  async exists(scope: string): Promise<boolean> {
    return this.store.has(scope);
  }

  async close(): Promise<void> {}
}
