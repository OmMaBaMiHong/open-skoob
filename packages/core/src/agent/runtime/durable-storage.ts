import { MemoryStorage, type Id, type Seq, type StorageWrite } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Pool, PoolClient } from "pg";

/** The host's existing execution lease, checked in the same transaction as a native commit. */
export type DurableStorageFence = (db: PoolClient) => Promise<void>;

/**
 * PG write-ahead storage for native Pi records. Like Pi's JSONL backend, reads,
 * ancestry, document deltas and validation reuse the upstream MemoryStorage.
 * Only detached, committed native batches are retained. Opening replays one
 * conversation's indexed log, in pages; it never scans other users' histories.
 */
export class PostgresDurableStorage extends MemoryStorage {
  private revision = 0;
  private ended = false;
  private line: Promise<unknown> = Promise.resolve();
  private constructor(private readonly pool: Pool, private readonly runtimeId: string,
    private readonly fence?: DurableStorageFence) { super(); }

  static async open(pool: Pool, scope: string, fence?: DurableStorageFence): Promise<PostgresDurableStorage> {
    const db = await pool.connect();
    try {
      await db.query("INSERT INTO agent_durable_runtime(scope) VALUES($1) ON CONFLICT(scope) DO NOTHING", [scope]);
      await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const { rows: [row] } = await db.query("SELECT id,revision FROM agent_durable_runtime WHERE scope=$1", [scope]);
      const storage = new PostgresDurableStorage(pool, String(row.id), fence);
      let after = 0;
      while (true) {
        const page = await db.query<{ seq: string; writes: string }>(
          "SELECT seq,writes FROM agent_durable_commit WHERE runtime_id=$1 AND seq>$2 AND seq<=$3 ORDER BY seq LIMIT 256",
          [row.id, after, row.revision]);
        for (const commit of page.rows) {
          storage.prepareCommit(JSON.parse(commit.writes) as StorageWrite[], Number(commit.seq) as Seq).apply();
          after = Number(commit.seq);
        }
        if (page.rows.length < 256) break;
      }
      storage.revision = Number(row.revision);
      await db.query("COMMIT");
      return storage;
    } catch (error) { await db.query("ROLLBACK"); throw error; }
    finally { db.release(); }
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    if (this.ended) return Promise.reject(new Error("Storage is closed"));
    const result = this.line.then(operation);
    this.line = result.catch(() => undefined);
    return result;
  }

  private async transaction<T>(action: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      await this.fence?.(db);
      const value = await action(db);
      await db.query("COMMIT");
      return value;
    } catch (error) {
      try { await db.query("ROLLBACK"); }
      catch (rollback) { throw new AggregateError([error, rollback], "Durable transaction rollback failed"); }
      throw error;
    } finally { db.release(); }
  }

  override mintId<I extends Id<string>>(): Promise<I> {
    return this.serial(() => this.transaction(async db => {
      const { rows: [row] } = await db.query(
        "UPDATE agent_durable_runtime SET next_id=next_id+1 WHERE id=$1 RETURNING next_id-1 AS id", [this.runtimeId]);
      const id = Number(row.id);
      if (!Number.isSafeInteger(id)) throw new Error("ID space is exhausted");
      return id as I;
    }));
  }

  override commit(writes: readonly StorageWrite[], context: Context): Promise<Seq> {
    return this.serial(async () => {
      context.abortSignal?.throwIfAborted();
      const prepared = this.prepareCommit(writes);
      let nextId = 2;
      for (const write of prepared.writes) {
        const id = "value" in write ? write.value.id : "record" in write ? write.record.id : undefined;
        if (id !== undefined) nextId = Math.max(nextId, id + 1);
      }
      await this.transaction(async db => {
        const updated = await db.query(`UPDATE agent_durable_runtime
          SET revision=revision+1,next_id=GREATEST(next_id,$3),updated_at=now()
          WHERE id=$1 AND revision=$2 RETURNING revision`, [this.runtimeId, this.revision, nextId]);
        if (!updated.rowCount) throw new Error("Durable storage owner changed; reopen from committed state");
        await db.query("INSERT INTO agent_durable_commit(runtime_id,seq,writes) VALUES($1,$2,$3)",
          [this.runtimeId, prepared.seq, JSON.stringify(prepared.writes)]);
      });
      this.revision = prepared.seq;
      return prepared.apply();
    });
  }

  override async close(context: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    await this.line;
    await super.close(context);
  }
}
