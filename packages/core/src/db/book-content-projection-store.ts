import { Client, type Pool } from "pg";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import { isEmbeddedDatabase, tryHoldProcessLock } from "./local-database.js";
import { assertBookExecutionWritable } from "./book-execution-transfer.js";
import { GeneralAgentError } from "./general-agent-events.js";

export interface BookProjectionStatus {
  target: string;
  relPath: string;
  attemptedVersion: string | null;
  successVersion: string | null;
  bodySha: string | null;
  status: "pending" | "running" | "succeeded" | "failed";
  attempts: number;
  attemptedAt: string | null;
  succeededAt: string | null;
  failedAt: string | null;
  lastError: string | null;
  retryAt: string | null;
}

export interface BookProjectionJournal {
  listBooks(): Promise<string[]>;
  list(bookId: string, target?: string): Promise<BookProjectionStatus[]>;
  sourcePaths(bookId: string): Promise<string[]>;
  withBookLock<T>(bookId: string, run: () => Promise<T>): Promise<T | undefined>;
  attempt(bookId: string, target: string, relPath: string, version: string): Promise<void>;
  succeed(bookId: string, target: string, version: string, bodySha: string | null): Promise<void>;
  fail(bookId: string, target: string, error: string): Promise<void>;
}

/** A durable reconciliation cursor, not another job service. Advisory locks expire with the connection. */
export class BookContentProjectionStore implements BookProjectionJournal {
  constructor(private readonly pool: Pool, private readonly retryMs = 30_000) {}
  async listBooks(): Promise<string[]> {
    return (await this.pool.query<{ id: string }>("SELECT slug AS id FROM book WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND NOT EXISTS (SELECT 1 FROM book_deletion WHERE book_deletion.slug=book.slug) ORDER BY slug")).rows.map(row => row.id);
  }
  async list(bookId: string, target?: string): Promise<BookProjectionStatus[]> {
    return (await this.pool.query<BookProjectionStatus>(`SELECT target,rel_path AS "relPath",attempted_version AS "attemptedVersion",
      success_version AS "successVersion",body_sha AS "bodySha",status,attempts,
      attempted_at::text AS "attemptedAt",succeeded_at::text AS "succeededAt",failed_at::text AS "failedAt",
      last_error AS "lastError",retry_at::text AS "retryAt" FROM book_content_projections WHERE book_id=$1
      ${target ? "AND target=$2" : ""} ORDER BY target`, target ? [bookId,target] : [bookId])).rows;
  }
  async sourcePaths(bookId: string): Promise<string[]> {
    const found = await this.pool.query<{ owner_user_id: string | null }>(
      "SELECT owner_user_id FROM book WHERE slug=$1", [bookId],
    );
    const ownerId = found.rows[0]?.owner_user_id;
    if (!ownerId) return [];
    // 记忆源清单走统一记忆 API（治理 P1：禁止直查 agent_memory_sources）。
    // 必须用 listSourceRefs（源表本体，行在即路径在）：墓碑占位行没有 head_revision，
    // 走 listSources 会被 INNER JOIN 丢掉，删除修复路径就不触发了（P1-2 回归修复）。
    const refs = await new AgentMemoryStore(this.pool)
      .listSourceRefs({ ownerId, domain: "book", domainId: bookId, branchKey: "main" });
    return refs.filter(ref => ref.startsWith("book-file:"))
      .map(ref => ref.slice("book-file:".length));
  }
  async withBookLock<T>(bookId: string, run: () => Promise<T>): Promise<T | undefined> {
    // Reading a cloud cache must not start paid index rebuilding on this device.
    try { await assertBookExecutionWritable(bookId, true, this.pool); }
    catch (error) {
      if (error instanceof GeneralAgentError) return undefined;
      throw error;
    }
    if (isEmbeddedDatabase()) {
      const release = tryHoldProcessLock(`book-content:${bookId}`);
      if (!release) return undefined;
      try {
        if ((await this.pool.query("SELECT 1 FROM book WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND slug=$1 AND NOT EXISTS (SELECT 1 FROM book_deletion WHERE slug=$1)", [bookId])).rowCount === 0) return undefined;
        return await run();
      } finally { release(); }
    }
    const db = new Client(this.pool.options);
    let connectionError: Error | undefined;
    db.on("error", error => { connectionError = error; });
    try {
      await db.connect();
      const locked = (await db.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [`book-content:${bookId}`])).rows[0]!.locked;
      if (!locked) return undefined;
      if ((await db.query("SELECT 1 FROM book WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND slug=$1 AND NOT EXISTS (SELECT 1 FROM book_deletion WHERE slug=$1)", [bookId])).rowCount === 0) return undefined;
      const result = await run();
      if (connectionError) throw connectionError;
      return result;
    } finally {
      // Dedicated connection: holding this lock cannot exhaust the business query pool.
      await db.end();
    }
  }
  async attempt(bookId: string, target: string, relPath: string, version: string): Promise<void> {
    await this.pool.query(`INSERT INTO book_content_projections(book_id,target,rel_path,attempted_version,status,attempts,attempted_at)
      SELECT $1,$2,$3,$4,'running',1,now() FROM book WHERE slug=$1 FOR SHARE
      ON CONFLICT(book_id,target) DO UPDATE SET
      rel_path=EXCLUDED.rel_path,attempted_version=EXCLUDED.attempted_version,status='running',
      attempts=CASE WHEN book_content_projections.attempted_version=EXCLUDED.attempted_version THEN book_content_projections.attempts+1 ELSE 1 END,
      attempted_at=now(),retry_at=NULL`, [bookId,target,relPath,version]);
  }
  async succeed(bookId: string, target: string, version: string, bodySha: string | null): Promise<void> {
    await this.pool.query(`UPDATE book_content_projections SET success_version=$3,body_sha=$4,status='succeeded',
      succeeded_at=now(),last_error=NULL,retry_at=NULL WHERE book_id=$1 AND target=$2 AND attempted_version=$3`, [bookId,target,version,bodySha]);
  }
  async fail(bookId: string, target: string, error: string): Promise<void> {
    await this.pool.query(`UPDATE book_content_projections SET status='failed',failed_at=now(),last_error=$3,
      retry_at=now()+(LEAST(600000,$4::double precision*power(2,LEAST(attempts-1,5)))*interval '1 millisecond')
      WHERE book_id=$1 AND target=$2`, [bookId,target,error.slice(0,2000),this.retryMs]);
  }
}
