/**
 * 工作流测试用的 Postgres schema 夹具。
 *
 * 事件存储迁到 PG 之后，工作流测试也得跑在真实数据库上 —— 乐观并发、lease
 * 抢占这些语义靠假对象测等于没测，而它们正是「两个进程同时推进把事件插乱」
 * 「重启后接不上进度」这类事故的防线。
 *
 * 隔离靠**每个用例一个 schema**：
 *   - 表名与生产完全一致，SQL 也就完全一致；
 *   - 用例之间互不可见，可以并行，工作流 id 写死也不会撞；
 *   - 在同一个 schema 上再建一个 store，就等价于「进程重启后重新打开同一个库」，
 *     正是重启续跑测试要的语义。
 *
 * 这里**只管 schema 与连接池**，不 new 具体的存储类：core 的用例测源码、
 * studio 的用例通过 `@skoob/core` 走构建产物，两者是不同的模块实例。夹具若
 * 自己 new，跨包用时 `instanceof WorkflowVersionConflictError` 就会失配 ——
 * 「重复创建工作流」会从「已存在」变成一个原始的版本冲突错误漏给用户。
 */
import { Pool } from "pg";
import { pruneStaleTestSchemas } from "./prune-test-schemas.js";

/**
 * 连接串（去掉 search_path 参数）。
 *
 * setup 会给全局连接串钉上 `options=-c search_path=skoob_test` 作为兜底护栏。
 * 本夹具要的是**更强**的隔离——每个用例一个 schema，所以必须先把那个参数摘掉：
 * 留着它，pg 会沿用连接串里的 search_path，夹具建的 schema 形同虚设，
 * 所有用例又落回同一个库里互相撞（实测表现为 "version conflict: expected 0, actual 10"）。
 */
const URL = (() => {
  const raw = process.env.SKOOB_DATABASE_URL?.trim();
  if (!raw) return undefined;
  const url = new globalThis.URL(raw);
  url.searchParams.delete("options");
  return url.toString();
})();

/** 没有数据库时整份用例跳过 —— 见文件头：假对象测不出这些语义。 */
export const hasTestDatabase = Boolean(URL);

export interface PgTestSchema {
  /** 已把 search_path 固定到本 schema 的连接池。 */
  readonly pool: Pool;
  readonly schema: string;
  cleanup(): Promise<void>;
}

let counter = 0;

/**
 * 建一个独立 schema 并建好工作流三张表。
 *
 * `options: -c search_path=...` 让这个池上的每个连接都只看得见自己的 schema，
 * 于是存储实现里的 SQL 一个字都不用改。
 */
export async function createPgTestSchema(): Promise<PgTestSchema> {
  if (!URL) throw new Error("createPgTestSchema requires SKOOB_DATABASE_URL.");
  counter += 1;
  const schema = `wftest_${process.pid}_${counter}`.toLowerCase().replace(/[^a-z0-9_]/g, "_");

  const bootstrap = new Pool({ connectionString: URL, max: 1 });
  try {
    // 顺手收掉上次跑测试留下的残留（进程已死的那些）。只在本进程第一次建时扫，
    // 不然每个用例都要遍历一遍 pg_namespace。
    if (counter === 1) await pruneStaleTestSchemas(bootstrap).catch(() => 0);
    await bootstrap.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  } finally {
    await bootstrap.end();
  }

  const pool = new Pool({
    connectionString: URL,
    max: 4,
    options: `-c search_path=${schema}`,
  });
  await pool.query(await workflowDdl());

  return {
    pool,
    schema,
    async cleanup() {
      await pool.end().catch(() => undefined);
      const drop = new Pool({ connectionString: URL, max: 1 });
      try {
        await drop.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await drop.end();
      }
    },
  };
}

/**
 * 工作流表的 DDL —— 从**真实迁移文件**里取，不手抄。
 *
 * 原来这里是一份手抄的 DDL，注释写着「与 005_workflow_events.sql 一致」，
 * 而那个文件根本不存在（工作流表一直由 pg-event-store.migrate() 建）。
 * 手抄的后果实测了一次：迁移 036 给 workflow_streams 加了 owner_user_id，
 * 手抄那份没有，于是 23 个用例齐刷刷报 "column owner_user_id does not exist"，
 * 而看起来像是存储实现写错了。
 *
 * 只挑工作流相关的迁移跑：这个夹具是给工作流用例的，把全套业务表建一遍
 * 会让每个用例的建 schema 从几十毫秒涨到几秒。
 */
async function workflowDdl(): Promise<string> {
  const { readFile, readdir } = await import("node:fs/promises");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "db", "migrations");
  const names = (await readdir(dir)).filter((f) => f.endsWith(".sql") && (f.includes("workflow") || f === "133_book_deletion.sql")).sort();
  const files = await Promise.all(names.map((n) => readFile(join(dir, n), "utf-8")));
  return [BASE_WORKFLOW_DDL, ...files].join("\n");
}

/**
 * 事件三张表的基线。
 *
 * 它们由 pg-event-store.migrate() 在运行时建（早于迁移文件体系），
 * 迁移文件只负责后来加的列与表，所以基线还得在这里给一份。
 */
const BASE_WORKFLOW_DDL = `
  CREATE TABLE IF NOT EXISTS workflow_streams (
    workflow_id text PRIMARY KEY,
    version     integer NOT NULL CHECK (version >= 0),
    execution_host text NOT NULL DEFAULT coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared')
  );
  CREATE TABLE IF NOT EXISTS workflow_events (
    event_id       text PRIMARY KEY,
    workflow_id    text NOT NULL REFERENCES workflow_streams(workflow_id),
    sequence       integer NOT NULL CHECK (sequence > 0),
    type           text NOT NULL,
    occurred_at    text NOT NULL,
    data_json      text NOT NULL,
    causation_id   text,
    correlation_id text,
    UNIQUE (workflow_id, sequence)
  );
  CREATE INDEX IF NOT EXISTS idx_workflow_events_stream
    ON workflow_events (workflow_id, sequence);
  CREATE TABLE IF NOT EXISTS workflow_leases (
    workflow_id      text PRIMARY KEY REFERENCES workflow_streams(workflow_id),
    owner_id         text NOT NULL,
    lease_expires_at bigint NOT NULL
  );
`;
