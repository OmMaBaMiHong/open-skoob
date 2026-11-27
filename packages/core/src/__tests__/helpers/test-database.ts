/**
 * 测试库护栏 —— 把所有测试的数据库访问关进一个专用 schema。
 *
 * 事件日志迁到 Postgres 之后，任何走 `requirePool()` 的测试都会连上
 * `SKOOB_DATABASE_URL` 指的那个库 —— 也就是**生产库**。实测跑一轮
 * studio 用例，生产表里就多出十几个 `creation-test-…` 工作流，而
 * worker 会真的去推进它们：既烧模型开销，又让「正在跑几个任务」失真。
 *
 * 所以在 setup 阶段改写连接串，把 search_path 钉到 `skoob_test`：
 * 表名与生产一致（SQL 不用改），数据落在另一个 schema（生产表不受影响）。
 * 需要更强隔离的用例（写死工作流 id、并发抢占）仍然各自建 schema。
 */
import { withTestMigrationLock } from "./test-migration-lock.js";

export const TEST_SCHEMA = "skoob_test";

/** 建测试 schema 的全局咨询锁（任取一个不与业务冲突的常量）。 */
const SETUP_LOCK_KEY = 728_193_641;
/** 记「这个 schema 已经跑到第几个迁移」，避免每个 worker 重跑一遍。 */
const SENTINEL_TABLE = "__migrations_applied";

/** A local test migration may use the shared PostgreSQL migration account. */
function testDatabaseUrl(): string | undefined {
  return process.env.SKOOB_TEST_DATABASE_URL?.trim() || process.env.SKOOB_DATABASE_URL?.trim();
}

/**
 * 加载仓库根的 `.env` 到 `process.env`（已存在的键不覆盖）。
 *
 * 不加载的后果是**静默跳过**：依赖 Postgres 的用例（事件存储、拆书状态机、
 * 数据库门禁）在 `SKOOB_DATABASE_URL` 缺席时走 `describe.skip` —— 一整片
 * 关键断言一条没跑，输出却是全绿。"看起来绿的"正是这套代码栽过的跟头。
 *
 * 自己解析而不用 dotenv：studio 包没有这个依赖，而两个包的 setup 要行为一致。
 * 只认最简单的 `KEY=VALUE`，够用。
 */
export async function loadRepoEnv(): Promise<void> {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const { dirname, resolve } = await import("node:path");
  const here = dirname(fileURLToPath(import.meta.url));
  const envPath = resolve(here, "..", "..", "..", "..", "..", ".env");
  let raw: string;
  try {
    raw = await readFile(envPath, "utf-8");
  } catch {
    return;   // 没有 .env 是正常的（CI 直接注入环境变量）。
  }
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (process.env[key] !== undefined) continue;   // 外部注入的优先
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}


/**
 * 建测试 schema，把**真实迁移文件**跑进去。**在 globalSetup 里调，全程一次。**
 *
 * 原来这里是一份手抄的 DDL（只有工作流三张表）—— 那是第二套 schema 定义：
 * 业务表迁进 PG 之后，用例打到 `tianmo_run` 之类的表就是「relation does not
 * exist」，而根因看起来像业务 bug。跑真迁移就没有这个漂移。
 *
 * 为什么必须在 globalSetup 而不是 setupFiles：setupFiles 是**每个 worker 跑一遍**。
 * 十几个 worker 同时往同一个 schema 建表会撞（CREATE TRIGGER 并发 → 死锁），
 * 加锁串行化又会让排在后面的 worker 等到 setup 超时 —— 表现是「冷启动整片红、
 * 再跑一次全绿」。建一次就没有这个问题。
 *
 * 没配数据库时什么都不做 —— 依赖数据库的用例会自行跳过。
 */
export async function createTestSchema(): Promise<void> {
  await loadRepoEnv();
  const raw = testDatabaseUrl();
  if (!raw || raw.includes("search_path")) return;

  // 动态 import：studio 包没有直接依赖 pg，静态 import 会在解析阶段
  // 静默失败，护栏形同虚设（实测 setup 显示 0ms、schema 根本没建）。
  let Pool: typeof import("pg").Pool;
  try {
    ({ Pool } = await import("pg"));
  } catch {
    console.warn("[test] 解析不到 pg，测试 schema 护栏未启用：用例可能写到生产表。");
    return;
  }
  /* 先用默认连接建 schema，再用**钉住 search_path 的连接**跑迁移。
     为什么不能靠 `SET search_path`：那是会话级的，而 pool 的后续查询未必落在
     同一条连接上 —— 实测迁移全都建到了 public，测试 schema 里一张表没有，
     报错却是几百个用例的 "relation does not exist"。连接参数才跟得住。 */
  const bootstrap = new Pool({ connectionString: raw, max: 1 });
  try {
    /*
     * 全局咨询锁：vitest 并行跑，每个 worker 都会进这里，而它们建的是**同一个**
     * schema。十几个迁移里有 CREATE TRIGGER / CREATE FUNCTION，并发执行会撞出
     * 死锁或 "tuple concurrently updated" —— 表现是一片用例在 setup 阶段整体挂掉，
     * 而单跑一个文件永远是绿的。串行化最省事，一轮也就多几百毫秒。
     */
    await bootstrap.query("SELECT pg_advisory_lock($1)", [SETUP_LOCK_KEY]);
    try {
      await bootstrap.query(`CREATE SCHEMA IF NOT EXISTS ${TEST_SCHEMA}`);
      const files = await migrationSql();
      /* 哨兵：schema 里已经有和迁移文件数目相同的「已建表标记」就不重跑。
         没有它的话每个 worker 都要排队跑一遍全部迁移，最后一个能等到超时。 */
      if (!(await schemaIsCurrent(bootstrap, files.length))) {
        /*
         * 过期就**推倒重建**，不在旧 schema 上重放。
         *
         * 迁移是历史，不是幂等的当前状态：010 把 asset 的 type 白名单收成
         * 五种，031 才加回 skill/author。在一个已经有 skill 行的 schema 上从头
         * 重放，走到 010 就是「check constraint violated by some row」——
         * 加一个迁移文件（哨兵数变了）就能让整片用例在 setup 阶段挂掉，
         * 而单跑一个文件永远是绿的。测试 schema 里的数据本来就是一次性的。
         */
        await bootstrap.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
        await bootstrap.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
        /* 搜索路径里**不要带 public**：迁移都是 `CREATE TABLE IF NOT EXISTS`，
           带上 public 它会看见**生产库**的同名表就跳过，测试 schema 里一张也
           建不出来。 */
        const scoped = new Pool({
          connectionString: raw, max: 1, options: `-c search_path=${TEST_SCHEMA}`,
        });
        try {
          await withTestMigrationLock(async () => {
            for (const sql of files) {
              // 迁移彼此有序且幂等（IF NOT EXISTS / OR REPLACE），重复跑没问题。
              await scoped.query(sql);
            }
          }, raw);
        } finally {
          await scoped.end();
        }
        await bootstrap.query(
          `CREATE TABLE IF NOT EXISTS ${TEST_SCHEMA}.${SENTINEL_TABLE} (applied integer PRIMARY KEY)`,
        );
        await bootstrap.query(
          `INSERT INTO ${TEST_SCHEMA}.${SENTINEL_TABLE} (applied) VALUES ($1)
           ON CONFLICT (applied) DO NOTHING`,
          [files.length],
        );
      } else {
        /* 复用分支：清掉上次运行残留的工作流行。skoob_test 的数据本来就是一次性的，
           而残留的 waiting_external 行会把新 run 挤出 listExternalRuns 的
           「ORDER BY updated_at LIMIT 50」窗口（最旧在前），表现为个别用例
           只在全量跑时失败、单跑永远绿。只动 run 链四张表，FK 级联带子表。 */
        await bootstrap.query(`TRUNCATE ${TEST_SCHEMA}.agent_run, ${TEST_SCHEMA}.agent_session,
          ${TEST_SCHEMA}.agent_input, ${TEST_SCHEMA}.agent_tool_call, ${TEST_SCHEMA}.agent_subtasks CASCADE`);
        /* chapter_draft 是章节重试瞬态行:残留会让下一个用例的正文"复用旧草稿"
           跳过写作会话,表现为 mock 未调用。同为一次性数据,一并清。 */
        await bootstrap.query(`TRUNCATE ${TEST_SCHEMA}.chapter_draft`);
      }
    } finally {
      await bootstrap.query("SELECT pg_advisory_unlock($1)", [SETUP_LOCK_KEY]);
    }
  } finally {
    await bootstrap.end();
  }

}

/**
 * 把这个 worker 的 `SKOOB_DATABASE_URL` 钉到测试 schema。
 *
 * 只改连接串，不建表 —— 表由 {@link createTestSchema} 在 globalSetup 里建好了。
 * （`process.env` 不跨进程，所以这一步必须每个 worker 各做一次。）
 */
export function useTestSchema(): void {
  const raw = testDatabaseUrl();
  if (!raw) return;
  if (raw.includes("search_path")) {
    process.env.SKOOB_DATABASE_URL = raw;
    return;
  }
  const url = new URL(raw);
  url.searchParams.set("options", `-c search_path=${TEST_SCHEMA}`);
  process.env.SKOOB_DATABASE_URL = url.toString();
}

/**
 * schema 是不是已经跑到最新。
 *
 * 加了新迁移文件（数目变了）就返回 false，重跑一遍 —— 迁移都是幂等的，
 * 已有的那些是 no-op，只有新的会真正生效。
 */
async function schemaIsCurrent(
  pool: import("pg").Pool, expected: number,
): Promise<boolean> {
  try {
    const { rows } = await pool.query<{ applied: number }>(
      `SELECT applied FROM ${TEST_SCHEMA}.${SENTINEL_TABLE} LIMIT 1`,
    );
    return rows[0]?.applied === expected;
  } catch {
    return false;   // 表还不存在 = 全新 schema
  }
}

/** 按编号顺序读全部迁移文件。 */
async function migrationSql(): Promise<string[]> {
  const { readFile, readdir } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "db", "migrations");
  const names = (await readdir(dir)).filter((n) => n.endsWith(".sql")).sort();
  return Promise.all(names.map((n) => readFile(join(dir, n), "utf-8")));
}
