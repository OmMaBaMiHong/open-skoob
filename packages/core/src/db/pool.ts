/**
 * Postgres 连接池 —— 业务事实的存储入口。
 *
 * 分层原则（见 docs/graph-assets.md §一）：
 *   Postgres  资产登记 / 使用计量 / 结算 / 配额 —— 要事务、索引、聚合的业务事实
 *   Neo4j     实体与关系、画像、模板 —— 知识本身
 *   对象存储  资产包 / 正文 / 封面 —— 大块内容
 *   sub2api   身份、会员、余额 —— 不动，只用 user_id 逻辑关联
 *
 * 部署：与 sub2api 共用同一个 Postgres 实例，但**独立数据库**（`skoob`）。
 * 不借它的表——它用 Atlas 管 schema，加表会在下次迁移冲突，且 api_keys 撞名。
 *
 * 数据库不可用时**不阻塞创作**：所有调用点都要能在 pool 为 null 时降级。
 * 本地开发不配 SKOOB_DATABASE_URL 就是这个状态，写书照常。
 */
import { Pool } from "pg";

/** Stable worker group; database selection does not change the execution host. */
export function executionHost(): string {
  const value = process.env.SKOOB_EXECUTION_HOST?.trim() || "shared";
  if (!/^[a-zA-Z0-9_.:-]+$/.test(value)) throw new Error("Invalid SKOOB_EXECUTION_HOST");
  return value;
}

let pool: Pool | null = null;
let attempted = false;

/**
 * 取连接池。未配置 `SKOOB_DATABASE_URL` 时返回 null —— 这是**正常状态**，
 * 不是错误：资产平台是增量能力，没有它创作链路照样跑。
 */
export function getPool(): Pool | null {
  if (attempted) return pool;
  attempted = true;
  const url = process.env.SKOOB_DATABASE_URL?.trim();
  if (!url) return null;
  const connection = new URL(url);
  if (process.env.SKOOB_EXECUTION_HOST) {
    // pg gives connection-string options precedence over Pool options. Keep
    // existing search_path/SSL settings while setting the host on every socket.
    connection.searchParams.set("options", `${connection.searchParams.get("options") ?? ""} -c skoob.execution_host=${executionHost()}`.trim());
  }
  pool = new Pool({
    connectionString: connection.href,
    /*
     * 默认 50。
     *
     * 从前是 10：每个请求光认人就要查一次 app_user，加上凭证、偏好、章节，
     * 十几个并发用户就把池排满，后面的请求全在等连接——表现成「整站变慢」，
     * 而 PG 本身闲着（服务端 max_connections 是 1024）。
     * 一个空闲连接的成本很低，卡在这里的代价却是整站延迟。
     */
    max: Number(process.env.SKOOB_DB_POOL_MAX ?? 50),
    // 建连超时给短一点：数据库挂了要快速降级，不能让创作请求卡在这里。
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
  // 连接池自身的错误（网络断开等）不能冒泡成未捕获异常搞崩进程。
  pool.on("error", (err) => {
    console.warn(`[db] pool error: ${err.message}`);
  });
  // pg-pool only handles errors while a client is idle in the pool. A database
  // disconnect between queries on a checked-out client must reach its caller's
  // next query/transaction failure instead of terminating the whole Node host.
  pool.on("connect", client => {
    client.on("error", err => console.warn(`[db] connection error: ${err.message}`));
  });
  return pool;
}

/**
 * 取连接池，取不到就抛。
 *
 * 用于**不能降级**的场景：工作流事件日志是工作流的全部事实，读不到事件会
 * 看起来像「工作流不存在」，接着就是重复建任务、进度归零、已完成步骤重跑。
 * 宁可起不来，也不能带着半个大脑跑。
 *
 * 与 getPool() 的区别正在于此：资产登记那类增量能力挂了不该拦住创作，
 * 所以那边返回 null 静默降级。
 */
export function requirePool(): Pool {
  const p = getPool();
  if (!p) {
    throw new Error(
      "未配置 SKOOB_DATABASE_URL：工作流事件日志需要 Postgres。"
      + "请在 .env 里设置数据库连接串后重启。",
    );
  }
  return p;
}

/** 关池（测试与优雅退出用）。 */
export async function closePool(): Promise<void> {
  const p = pool;
  pool = null;
  attempted = false;
  if (p) await p.end().catch(() => undefined);
}

/** 仅测试用：注入一个假池。 */
export function __setPoolForTest(p: Pool | null): void {
  pool = p;
  attempted = true;
}

/**
 * 执行查询；数据库不可用或查询失败时返回 fallback 而不是抛错。
 *
 * 资产平台的所有读写都走这里：**记账失败不该让用户写不了书**。
 * 真正需要感知失败的调用点（比如上传后要告诉用户成功与否）自己判断返回值。
 */
export async function query<T>(
  sql: string,
  params: ReadonlyArray<unknown>,
  fallback: T[] = [],
): Promise<T[]> {
  const p = getPool();
  if (!p) return fallback;
  try {
    const res = await p.query(sql, params as unknown[]);
    return res.rows as T[];
  } catch (error) {
    console.warn(`[db] query failed: ${error instanceof Error ? error.message : String(error)}`);
    return fallback;
  }
}

/**
 * 执行查询，失败就抛。
 *
 * 用于**状态本身**的读写：拆书进行到哪一关、是否验收通过、模板能不能对外，
 * 这些是唯一事实源。写不进去而流程继续，等于这次拆书没有任何人知道——
 * 实测代价是一本 1440 章的书拆了几小时，登记那行是
 * `.catch(() => false)` 且日志写着「拆书继续，可稍后补登记」。
 *
 * 与 {@link query} 的分工就在这里：计量、热度那类记账失败不该拦住创作，
 * 走 query 降级；状态机走这里，写不了就停。
 */
export async function queryStrict<T>(
  sql: string,
  params: ReadonlyArray<unknown>,
): Promise<T[]> {
  const p = getPool();
  if (!p) {
    throw new Error(
      "未配置 SKOOB_DATABASE_URL：拆书状态机需要 Postgres。"
      + "请在 .env 里设置数据库连接串后重启。",
    );
  }
  const res = await p.query(sql, params as unknown[]);
  return res.rows as T[];
}
