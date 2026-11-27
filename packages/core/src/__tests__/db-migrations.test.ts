/**
 * 迁移执行器与启动自检的四条真相：
 *   1. 记账表说了算 —— 表存在不代表迁移跑过（历史上就是这么漏掉三个迁移的）；
 *   2. 重复应用是安全的 —— 迁移都写成幂等，重跑不炸；
 *   3. 有待应用的迁移，启动自检必须**拦住**，而不是让服务半死不活地起来；
 *   4. 已应用的文件被改过要警告，但不拦启动 —— 拦下来只会挡住本地开发。
 *
 * 需要 SKOOB_DATABASE_URL；没配就整体跳过（与本仓库其他 PG 用例同一约定）。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Pool } from "pg";
import {
  applyMigrations, migrationStatus, assertDatabaseReady, listMigrations, ensureMigrationTable,
} from "../db/migrations.js";
import { withTestMigrationLock } from "./helpers/test-migration-lock.js";

const URL = (() => {
  const raw = process.env.SKOOB_DATABASE_URL?.trim();
  if (!raw) return undefined;
  const url = new globalThis.URL(raw);
  url.searchParams.delete("options");
  return url.toString();
})();

const describeDb = URL ? describe : describe.skip;

let pool: Pool;
let schema = "";
let counter = 0;

const applyTestMigrations = (options?: Parameters<typeof applyMigrations>[1]) =>
  withTestMigrationLock(() => applyMigrations(pool, options), URL);

beforeEach(async () => {
  if (!URL) return;
  counter += 1;
  schema = `migtest_${process.pid}_${counter}`;
  const boot = new Pool({ connectionString: URL, max: 1 });
  try {
    await boot.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  } finally {
    await boot.end();
  }
  pool = new Pool({ connectionString: URL, max: 2, options: `-c search_path=${schema}` });
});

afterEach(async () => {
  if (!URL) return;
  await pool.end().catch(() => undefined);
  const drop = new Pool({ connectionString: URL, max: 1 });
  try {
    await drop.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await drop.end();
  }
});

describeDb("迁移执行器", () => {
  it("113 按 source 隔离分享 slug 并保留已发出的 token", async () => {
    const files = new Map((await listMigrations()).map((file) => [file.name, file.sql]));
    for (const name of [
      "106_decon_share_token.sql",
      "107_share_token_source.sql",
    ]) {
      const sql = files.get(name);
      if (!sql) throw new Error(`缺少迁移 ${name}`);
      await pool.query(sql);
    }

    const slug = "same-slug";
    await pool.query(
      "INSERT INTO decon_share_token (token, asset_id, slug, created_by) VALUES ($1,0,$2,'owner')",
      ["legacy-token", slug],
    );

    const migration = files.get("113_decon_share_source_slug_unique.sql");
    if (!migration) throw new Error("缺少迁移 113_decon_share_source_slug_unique.sql");
    await pool.query(migration);

    const preserved = await pool.query<{ token: string; source: string }>(
      "SELECT token, source FROM decon_share_token WHERE slug=$1",
      [slug],
    );
    expect(preserved.rows).toHaveLength(1);
    expect(preserved.rows[0]?.source).toBe("deconstruction");

    await pool.query(
      "INSERT INTO decon_share_token (token, asset_id, slug, created_by, source) VALUES ($1,0,$2,'owner','book')",
      ["book-token", slug],
    );
    await expect(pool.query(
      "INSERT INTO decon_share_token (token, asset_id, slug, source) VALUES ($1,0,$2,'book')",
      ["duplicate-book-token", slug],
    )).rejects.toMatchObject({ code: "23505" });

    const both = await pool.query<{ source: string }>(
      "SELECT source FROM decon_share_token WHERE slug=$1 ORDER BY source",
      [slug],
    );
    expect(both.rows.map((row) => row.source)).toEqual(["book", "deconstruction"]);
  });

  it("138 清除图谱临时 Token 扩展，保留作品与拆书链接并恢复原唯一约束", async () => {
    const files = new Map((await listMigrations()).map(file => [file.name, file.sql]));
    for (const name of ["106_decon_share_token.sql", "107_share_token_source.sql", "113_decon_share_source_slug_unique.sql"]) {
      await pool.query(files.get(name)!);
    }
    // Simulate the already-applied graph extensions that are being retired.
    await pool.query(`ALTER TABLE decon_share_token ADD COLUMN graph_id text, ADD COLUMN source_owner_id text,
      ADD COLUMN expires_at timestamptz, ADD COLUMN revoked_at timestamptz;
      DROP INDEX decon_share_token_source_slug_uidx;
      CREATE UNIQUE INDEX decon_share_token_source_slug_uidx ON decon_share_token(source,slug) WHERE source NOT IN ('graph-book','graph-deconstruction');
      CREATE UNIQUE INDEX decon_share_token_graph_creator_uidx ON decon_share_token(source,slug,created_by) WHERE source IN ('graph-book','graph-deconstruction')`);
    await pool.query("INSERT INTO decon_share_token(token,asset_id,slug,source,created_by) VALUES('graph-one',0,'same-book','graph-book','reader-one'),('graph-two',0,'same-book','graph-book','reader-two'),('graph-decon',0,'same-book','graph-deconstruction','reader-one')");
    await pool.query("INSERT INTO decon_share_token(token,asset_id,slug,source) VALUES('old-work',0,'same-book','book')");
    await pool.query("INSERT INTO decon_share_token(token,asset_id,slug,source) VALUES('old-decon',0,'same-book','deconstruction')");
    await pool.query(files.get("138_remove_graph_share_tokens.sql")!);
    await pool.query(files.get("138_remove_graph_share_tokens.sql")!);
    expect((await pool.query("SELECT token FROM decon_share_token ORDER BY token")).rows).toEqual([{ token: "old-decon" }, { token: "old-work" }]);
    const columns = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='decon_share_token'", [schema])).rows.map(row => row.column_name);
    for (const name of ["graph_id", "source_owner_id", "expires_at", "revoked_at"]) expect(columns).not.toContain(name);
    await expect(pool.query("INSERT INTO decon_share_token(token,asset_id,slug,source) VALUES('duplicate-work',0,'same-book','book')")).rejects.toMatchObject({ code: "23505" });
  });

  it("空库上把全部迁移应用一遍，并逐个记账", async () => {
    const files = await listMigrations();
    expect(files.length).toBeGreaterThan(0);

    const ran = await applyTestMigrations();
    expect(ran).toBe(files.length);

    const status = await migrationStatus(pool);
    expect(status.pending).toEqual([]);
    expect(status.total).toBe(files.length);
  });

  it("再跑一次是空操作（幂等，不会重复应用）", async () => {
    await applyTestMigrations();
    expect(await applyTestMigrations()).toBe(0);
  });

  /**
   * `--force` 曾经被当成「都幂等所以随便重跑」，不成立：
   * 迁移按历史顺序写，中间某一版的约束比今天窄，在数据齐全的库上重放
   * 等于拿旧约束去校验新数据。这条把真实边界钉住——修不了就别让它假装能修，
   * 销漂移账有 --reapply。
   */
  it("--force 在数据齐全的库上会失败，并指名是哪个迁移", async () => {
    await applyTestMigrations();
    await expect(applyTestMigrations({ force: true }))
      .rejects.toThrow(/迁移 \d+_.+\.sql 失败/);
  });

  it("--dry 只数不跑：库里不会多出表", async () => {
    const files = await listMigrations();
    expect(await applyTestMigrations({ dry: true })).toBe(files.length);
    const t = await pool.query<{ n: string }>(
      "SELECT count(*) n FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'asset'",
      [schema],
    );
    expect(Number(t.rows[0]!.n)).toBe(0);
  });

  /**
   * 这条对着真出过的事故：009/010/011 三个迁移的表和列都在库里，
   * 但 schema_migration 里没有记录——因为它们是手工跑的。
   * 「表在不在」不能作为「迁移跑没跑」的判据，只有记账表能。
   */
  it("表已存在但没记账，仍然算作待应用", async () => {
    await ensureMigrationTable(pool);
    // 手工把第一个迁移的 DDL 跑进去，但不记账。
    const [first] = await listMigrations();
    await pool.query(first!.sql);

    const status = await migrationStatus(pool);
    expect(status.pending).toContain(first!.name);
  });

  /**
   * 漂移销账：已应用的文件后来被改过，sha 对不上，每次迁移都警告一行。
   * `--force` 能清掉，但要把全部迁移重跑一遍；定点重跑只碰指定的那几个。
   */
  it("--reapply 只重跑指定的文件，并把 sha 销账", async () => {
    await applyTestMigrations();
    const [first, second] = await listMigrations();
    await pool.query(
      "UPDATE schema_migration SET sha256 = 'drifted' WHERE name = ANY($1)",
      [[first!.name, second!.name]],
    );
    expect((await migrationStatus(pool)).drifted).toEqual([first!.name, second!.name]);

    expect(await applyTestMigrations({ reapply: [first!.name] })).toBe(1);

    const status = await migrationStatus(pool);
    expect(status.drifted).toEqual([second!.name]);
    expect(status.pending).toEqual([]);
  });

  it("--reapply 指定不存在的文件名，直接报错而不是静默跑过", async () => {
    await applyTestMigrations();
    await expect(applyTestMigrations({ reapply: ["999_不存在.sql"] }))
      .rejects.toThrow(/999_不存在\.sql/);
  });

  /**
   * 090 补的是 044 被就地改过的那笔账：044 的种子带 ON CONFLICT DO NOTHING，
   * 所以改文件对已经跑过 044 的老库一点效果都没有。
   */
  it("090 把老库里的 genre/fantasy 名字补齐成「脑洞流」，且不踩掉第三个值", async () => {
    await applyTestMigrations();
    const name = async () => (await pool.query<{ name: string }>(
      "SELECT name FROM asset_category WHERE kind = 'genre' AND slug = 'fantasy'",
    )).rows[0]?.name;
    expect(await name()).toBe("脑洞流");

    const rename = "090_asset_category_fantasy_rename.sql";
    // 老库的样子：044 应用得早，种子还是改名前的「玄幻奇幻」。
    await pool.query("UPDATE asset_category SET name = '玄幻奇幻' WHERE kind = 'genre' AND slug = 'fantasy'");
    await applyTestMigrations({ reapply: [rename] });
    expect(await name()).toBe("脑洞流");

    // 后台手工改成别的值：090 是按旧值定向更新的，不该覆盖它。
    await pool.query("UPDATE asset_category SET name = '运营改过的名字' WHERE kind = 'genre' AND slug = 'fantasy'");
    await applyTestMigrations({ reapply: [rename] });
    expect(await name()).toBe("运营改过的名字");
  });
});

describeDb("启动自检", () => {
  it("有待应用的迁移就拦住启动，并说明怎么修", async () => {
    await expect(assertDatabaseReady(pool)).rejects.toThrow(/没跑|db:migrate/);
  });

  it("迁移跑齐之后放行", async () => {
    await applyTestMigrations();
    await expect(assertDatabaseReady(pool)).resolves.toBeUndefined();
  });

  it("已应用的文件被改过：警告但不拦启动", async () => {
    await applyTestMigrations();
    const [first] = await listMigrations();
    await pool.query("UPDATE schema_migration SET sha256 = 'changed' WHERE name = $1", [first!.name]);

    const status = await migrationStatus(pool);
    expect(status.drifted).toContain(first!.name);
    await expect(assertDatabaseReady(pool)).resolves.toBeUndefined();
  });
});

describe("连不上数据库", () => {
  it("报错要说清是什么问题、怎么修（不是一句 ECONNREFUSED）", async () => {
    const bad = new Pool({
      connectionString: "postgres://nobody:nope@127.0.0.1:1/none",
      max: 1,
      connectionTimeoutMillis: 1500,
    });
    try {
      await expect(assertDatabaseReady(bad)).rejects.toThrow(/docker compose up -d postgres/);
    } finally {
      await bad.end().catch(() => undefined);
    }
  });
});
