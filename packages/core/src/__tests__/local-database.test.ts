/**
 * 本地客户端内嵌库（PGlite + socket）的契约：现有 `pg` 数据层原样能跑。
 *
 * 不连 skoob-postgres，内存库自己起自己关；全套迁移要跑一遍，所以超时给足。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client, Pool } from "pg";
import { applyMigrations, assertDatabaseReady } from "../db/migrations.js";
import { onEmbeddedNotification, processLease, startLocalDatabase, tryHoldProcessLock, type LocalDatabase } from "../db/local-database.js";
import { appendWorkbenchEvent, migrateWorkbenchEvents, readWorkbenchEvents } from "../db/workbench-events.js";
import { BookContentProjectionStore } from "../db/book-content-projection-store.js";

let local: LocalDatabase;
let pool: Pool;

beforeAll(async () => {
  local = await startLocalDatabase({ dataDir: "memory://" });
  pool = new Pool({ connectionString: local.url, max: 8 });
  await applyMigrations(pool);
}, 120_000);

afterAll(async () => {
  await pool?.end().catch(() => undefined);
  await local?.stop();
});

describe("内嵌库", () => {
  it("只读云端缓存不会自动重建索引，用户取得执行租约后才允许", async () => {
    const bookId = "local-cloud-cache-projection";
    await pool.query("INSERT INTO book(slug,title,config,execution_transfer) VALUES($1,$1,'{}',$2)", [bookId,
      JSON.stringify({ direction: "incoming", status: "ready", expiresAt: 0 })]);
    const store = new BookContentProjectionStore(pool);
    let runs = 0;
    try {
      expect(await store.withBookLock(bookId, async () => ++runs)).toBeUndefined();
      expect(runs).toBe(0);
      await pool.query("UPDATE book SET execution_transfer=execution_transfer || jsonb_build_object('expiresAt',$2::bigint) WHERE slug=$1", [bookId, Date.now() + 60_000]);
      expect(await store.withBookLock(bookId, async () => ++runs)).toBe(1);
    } finally { await pool.query("DELETE FROM book WHERE slug=$1", [bookId]); }
  });

  it("全套迁移跑完，服务启动自检通过", async () => {
    await expect(assertDatabaseReady(pool)).resolves.toBeUndefined();
    const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public'");
    expect(rows[0]!.n).toBeGreaterThan(100);
  });

  it("多个连接并发查询都能拿到结果", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => pool.query<{ v: number }>("SELECT $1::int AS v", [i])));
    expect(results.map(r => r.rows[0]!.v)).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it("多个连接同时发带参数的查询：每个连接拿到的都是自己的结果（不串 portal）", async () => {
    // 扩展协议的 Parse/Bind/Execute 若被别的连接插队，会报 portal "" does not exist 或拿到别人的行
    const rounds = await Promise.all(Array.from({ length: 200 }, (_, i) =>
      pool.query<{ v: string; w: number }>("SELECT $1::text AS v, length($1::text) AS w FROM generate_series(1, $2::int) LIMIT 1", [`q${i}`, (i % 5) + 1])));
    expect(rounds.map(r => r.rows[0]!.v)).toEqual(Array.from({ length: 200 }, (_, i) => `q${i}`));
  });

  it("大份中文作品数据排队发送时不会被后续查询覆盖", async () => {
    const content = "书".repeat(1024 * 1024);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => pool.query<{ body: string; n: number }>({
      text: "SELECT $1::text AS body, $2::int AS n", values: [content + i, i], query_timeout: 5_000,
    })));
    for (const [i, result] of results.entries()) {
      expect(result.rows[0]!.body).toBe(content + i);
      expect(result.rows[0]!.n).toBe(i);
    }
    expect((await pool.query("SELECT 1 AS n")).rows[0].n).toBe(1);
  }, 10_000);

  it("接收大份同步参数时不会为每个网络分片重新拼接整份数据", async () => {
    const content = "x".repeat(4 * 1024 * 1024);
    const concat = Buffer.concat;
    let copied = 0;
    const spy = vi.spyOn(Buffer, "concat").mockImplementation((chunks, length) => {
      copied += length ?? chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      return concat(chunks, length);
    });
    try {
      const result = await pool.query("SELECT length($1::text)::int AS n", [content]);
      expect(result.rows[0].n).toBe(content.length);
      expect(copied).toBeLessThan(content.length * 8);
      expect((await pool.query("SELECT 1 AS n")).rows[0].n).toBe(1);
    } finally { spy.mockRestore(); }
  });

  it("一条查询出错后，库照常可用（不会整体卡住）", async () => {
    await expect(pool.query("SELECT * FROM no_such_table_xyz")).rejects.toThrow();
    const results = await Promise.all([1, 2, 3].map(v => pool.query<{ v: number }>("SELECT $1::int AS v", [v])));
    expect(results.map(r => r.rows[0]!.v)).toEqual([1, 2, 3]);
  });

  it("连接带着未提交的事务断开：自动回滚，别的连接不被卡住", async () => {
    await pool.query("CREATE TABLE IF NOT EXISTS _local_abandon (k text PRIMARY KEY)");
    const lost = new Client({ connectionString: local.url });
    await lost.connect();
    await lost.query("BEGIN");
    await lost.query("INSERT INTO _local_abandon VALUES ('x')");
    await lost.end();
    const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM _local_abandon");
    expect(rows[0]!.n).toBe(0);
  });

  it("事务里的写入在提交前对别的连接不可见，回滚后不留痕", async () => {
    await pool.query("CREATE TABLE IF NOT EXISTS _local_probe (k text PRIMARY KEY)");
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query("INSERT INTO _local_probe VALUES ('a')");
      // 别的连接排队等事务结束——先提交，再看它读到什么
      const outside = pool.query<{ n: number }>("SELECT count(*)::int AS n FROM _local_probe");
      await tx.query("ROLLBACK");
      expect((await outside).rows[0]!.n).toBe(0);
    } finally { tx.release(); }
  });

  it("LISTEN 收不到别的连接发的 NOTIFY（单会话限制，所以本地模式走进程内通知）", async () => {
    const listener = new Client({ connectionString: local.url });
    await listener.connect();
    try {
      const got: string[] = [];
      listener.on("notification", m => got.push(m.payload ?? ""));
      await listener.query("LISTEN skoob_local_probe");
      await pool.query("SELECT pg_notify('skoob_local_probe', 'hello')");
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(got).toEqual([]);
    } finally { await listener.end(); }
  });

  it("写工作台事件时发进程内通知；读方排在事务后面，读到的是提交后的数据", async () => {
    process.env.SKOOB_DATABASE_EMBEDDED = "1";
    await migrateWorkbenchEvents(pool);
    const seen: number[] = [];
    let reading: Promise<void> | undefined;
    const off = onEmbeddedNotification("skoob_workbench", bookId => {
      reading = readWorkbenchEvents(pool, bookId, 0).then(rows => { seen.push(...rows.map(r => r.sequence)); });
    });
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await appendWorkbenchEvent(tx, "local-probe-book", "probe", { ok: true });
      await tx.query("COMMIT");
      await reading;
      expect(seen).toEqual([1]);
    } finally { off(); tx.release(); delete process.env.SKOOB_DATABASE_EMBEDDED; }
  });
});

describe("进程内锁（替代单会话下失效的会话锁）", () => {
  it("同一个键只能拿一次，释放后可再拿", () => {
    const release = tryHoldProcessLock("probe");
    expect(release).not.toBeNull();
    expect(tryHoldProcessLock("probe")).toBeNull();
    release!(); release!();
    const again = tryHoldProcessLock("probe");
    expect(again).not.toBeNull();
    again!();
  });

  it("lease 释放后同一工作可再次认领", async () => {
    const lease = processLease("deconstruction:x");
    expect(processLease("deconstruction:x")).toBeNull();
    await lease!.release();
    const next = processLease("deconstruction:x");
    expect(next).not.toBeNull();
    await next!.release();
  });
});
