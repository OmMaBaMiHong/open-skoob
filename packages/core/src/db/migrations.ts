/**
 * 迁移的应用与自检 —— CLI 与服务启动共用同一份逻辑。
 *
 * 原来这套逻辑只活在 `scripts/migrate.mts` 里，服务启动时没人检查迁移跑没跑。
 * 后果是：漏跑一次迁移，表现不是「一条清楚的报错」，而是运行到某个功能才
 * 崩在一句 `column ... does not exist` 上——那时候已经很难看出根因了。
 *
 * 现在 CLI 与启动自检读同一个目录、算同一个 sha、认同一张 `schema_migration` 表。
 *
 * ⚠️ `.sql` 文件要跟着构建产物走：由 `scripts/copy-assets.mjs` 把
 * `db/migrations` 拷进 dist（别改回手写 `cp -R`，tsc 已经建好同名目录时
 * 那条命令会拷成 `dist/db/migrations/migrations/`）。少了这一步，打包后的
 * 服务找不到迁移文件，自检会退化成「只检查连接」。
 */
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Pool } from "pg";

/** 迁移目录：dev 下是 src/db/migrations，构建后是 dist/db/migrations（build 脚本会拷）。 */
export function migrationsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "migrations");
}

export interface MigrationFile {
  readonly name: string;
  readonly sql: string;
  readonly sha256: string;
}

export async function listMigrations(): Promise<ReadonlyArray<MigrationFile>> {
  const dir = migrationsDir();
  const names = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const out: MigrationFile[] = [];
  for (const name of names) {
    const sql = await readFile(join(dir, name), "utf-8");
    out.push({ name, sql, sha256: createHash("sha256").update(sql).digest("hex") });
  }
  return out;
}

/** 建记账表（幂等）。没有它就无从知道哪些迁移跑过。 */
export async function ensureMigrationTable(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migration (
      name        TEXT PRIMARY KEY,
      sha256      TEXT NOT NULL,
      applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
}

export async function appliedMigrations(pool: Pool): Promise<ReadonlyMap<string, string>> {
  const res = await pool.query<{ name: string; sha256: string }>(
    "SELECT name, sha256 FROM schema_migration",
  );
  return new Map(res.rows.map((r) => [r.name, r.sha256]));
}

export interface MigrationStatus {
  /** 还没应用的迁移文件名。 */
  readonly pending: ReadonlyArray<string>;
  /** 已应用但文件内容变过的——改已应用的迁移是危险操作，必须显式提示。 */
  readonly drifted: ReadonlyArray<string>;
  readonly total: number;
}

export async function migrationStatus(pool: Pool): Promise<MigrationStatus> {
  await ensureMigrationTable(pool);
  const files = await listMigrations();
  const applied = await appliedMigrations(pool);
  const pending: string[] = [];
  const drifted: string[] = [];
  for (const f of files) {
    const prev = applied.get(f.name);
    if (prev === undefined) pending.push(f.name);
    else if (prev !== f.sha256) drifted.push(f.name);
  }
  return { pending, drifted, total: files.length };
}

export interface ApplyOptions {
  /** 只列出待应用的，不真跑。 */
  readonly dry?: boolean;
  /**
   * 重跑全部。**只适用于空库/重建**，别拿它去销漂移账。
   *
   * 迁移是按历史顺序写的，中间某一版的约束往往比今天窄：010 的
   * `asset_type_check` 只认 5 个 type，031 之后才放宽到含 'skill'/'author'。
   * 在一个数据齐全的库上重放 010，就是拿旧的窄约束去校验新数据，报
   * 「violated by some row」——数据其实合法，是我们在往回覆盖历史。
   * 082 也有同类问题。给每个文件补守卫治标不治本（本质是重放历史这件事
   * 不成立），所以这里只把边界说清楚。
   *
   * 要销「已应用但文件变过」的账，用 `reapply` 定点跑那几个文件。
   */
  readonly force?: boolean;
  /**
   * 定点重跑这几个文件（文件名全名），哪怕记账表里已经有了。
   *
   * 用途是**销掉内容漂移**：某个已应用的迁移文件后来被改过，记账表里的 sha
   * 就对不上了，每次迁移都会警告一行。`--force` 能清掉，但它会把全部迁移
   * 重跑一遍——为了两个文件动整库，代价不对等。定点重跑只碰指定的那几个，
   * 跑完顺带把 sha 更新成当前文件内容。
   *
   * 前提是那个文件本身幂等（本仓库的迁移都是）。不幂等的别用这个，
   * 老老实实新加一个迁移文件。
   */
  readonly reapply?: ReadonlyArray<string>;
  readonly log?: (line: string) => void;
}

/**
 * 应用迁移。
 *
 * 每个文件在**独立事务**里执行：一个失败不会把前面成功的回滚掉，
 * 也不会让后面的带着半截 schema 继续跑。
 */
export async function applyMigrations(pool: Pool, options: ApplyOptions = {}): Promise<number> {
  const log = options.log ?? (() => undefined);
  await ensureMigrationTable(pool);
  const files = await listMigrations();
  const applied = await appliedMigrations(pool);

  const reapply = new Set(options.reapply ?? []);
  for (const name of reapply) {
    if (!files.some((f) => f.name === name)) {
      throw new Error(`--reapply 指定的迁移不存在：${name}`);
    }
  }

  let ran = 0;
  for (const file of files) {
    const previous = applied.get(file.name);
    if (previous !== undefined && !options.force && !reapply.has(file.name)) {
      // 内容变了但已应用过：明确警告，不悄悄跳过。改迁移文件是很危险的操作。
      if (previous !== file.sha256) {
        log(`⚠ ${file.name} 已应用，但文件内容已变更（销账：db:migrate -- --reapply ${file.name}）。`);
      }
      continue;
    }
    if (options.dry) {
      log(`· 待应用 ${file.name}`);
      ran += 1;
      continue;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (file.name === "218_retire_pi_execution_log.sql") {
        const { convertLegacyPi } = await import("./migrations/218/convert-legacy.mjs");
        await convertLegacyPi(client);
      }
      await client.query(file.sql);
      await client.query(
        `INSERT INTO schema_migration (name, sha256) VALUES ($1,$2)
         ON CONFLICT (name) DO UPDATE SET sha256 = EXCLUDED.sha256, applied_at = now()`,
        [file.name, file.sha256],
      );
      await client.query("COMMIT");
      log(`✓ ${file.name}`);
      ran += 1;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      const message = error instanceof Error ? error.message : String(error);
      log(`✗ ${file.name}：${message}`);
      throw new Error(`迁移 ${file.name} 失败，已回滚该文件的全部改动。`);
    } finally {
      client.release();
    }
  }
  return ran;
}

/**
 * 服务启动自检。
 *
 * Postgres 现在是**硬依赖**（智能体名册与聊天消息都在里面），所以起不来要
 * 起得干脆、报得清楚——半死不活地跑起来，然后在某个功能里崩一句
 * `relation "agent" does not exist`，排查成本高得多。
 *
 * 只检查、不自动迁移：自动迁移会让「谁在什么时候改了生产 schema」变得不可追。
 */
export async function assertDatabaseReady(pool: Pool): Promise<void> {
  try {
    await pool.query("SELECT 1");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `连不上 Postgres：${message}\n`
      + "Postgres 是必需的（智能体名册与聊天消息都在里面）。\n"
      + "  本地：docker compose up -d postgres\n"
      + "  然后：在 .env 配 SKOOB_DATABASE_URL，再跑 npm run db:migrate",
    );
  }

  const status = await migrationStatus(pool);
  if (status.pending.length > 0) {
    throw new Error(
      `有 ${status.pending.length} 个数据库迁移没跑：${status.pending.join(", ")}\n`
      + "执行 npm run db:migrate 后重启。",
    );
  }
  if (status.drifted.length > 0) {
    // 不拦启动：内容漂移多半是本地改过迁移文件，拦下来只会挡住开发。
    console.warn(
      `[db] ⚠ 这些迁移已应用但文件内容变过：${status.drifted.join(", ")}`
      + "（改已应用的迁移不会自动生效：schema 变更要新加一个迁移文件；"
      + "确认当前文件幂等且库已对齐后，用 npm run db:migrate -- --reapply <文件名> 销账）",
    );
  }
}
