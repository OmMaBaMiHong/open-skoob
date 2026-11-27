/**
 * Neo4j storage — plain class port of skoob-tianyan Neo4jService.
 * 去掉 NestJS 装饰器,配置由构造参数注入(参考 Phase 5 Task 1 Step 4)。
 */
import neo4j, {
  type Driver,
  type Session,
  type Result,
  type Record as Neo4jRecord,
} from "neo4j-driver";

export interface Neo4jConfig {
  uri: string;
  user: string;
  password: string;
}

export class Neo4jService {
  private driver: Driver | null = null;
  private initialized = false;
  private lastProbeOk: boolean | null = null;
  private lastProbeAt = 0;
  private probing = false;
  private static readonly PROBE_TTL_MS = 30_000;

  constructor(private readonly config: Neo4jConfig) {}

  private ensureConnected(): void {
    if (this.initialized) return;
    this.initialized = true;

    const { uri, user, password } = this.config;
    if (!password) {
      console.warn("Neo4j password not set — Neo4j connection disabled");
      return;
    }

    try {
      /*
       * 重试预算必须能盖住一次 Neo4j 重启 —— 拆书是跑几小时的批作业。
       *
       * `executeRead/executeWrite` 用的是托管事务，驱动本来就会对
       * 「连接被服务端关闭」这类瞬时错误重试，但默认只重试 30 秒。
       * 实测一次容器重启（容器起来 + JVM 启动 + 库恢复）要 40~90 秒，
       * 于是预算先耗尽、异常抛到上层，一次闪断就把跑了几小时的拆书废掉：
       *   「脉络师」执行中断：Connection was closed by server
       *
       * `connectionAcquisitionTimeout` 一起放宽：重试期间要能等到池子里
       * 重新建起来的连接，不然重试还没开始就先在取连接这步失败了。
       *
       * 可用 SKOOB_NEO4J_RETRY_MS 调；设 0 回到驱动默认（想让它快速失败时用）。
       */
      const retryMs = Number(process.env.SKOOB_NEO4J_RETRY_MS ?? 120_000);
      this.driver = neo4j.driver(uri, neo4j.auth.basic(user, password), {
        maxConnectionLifetime: 30 * 60 * 1000,
        maxConnectionPoolSize: 50,
        connectionAcquisitionTimeout: Math.max(10_000, retryMs),
        connectionTimeout: 2000,
        ...(retryMs > 0 ? { maxTransactionRetryTime: retryMs } : {}),
      });
      console.log(`Neo4j driver created for ${uri} (lazy init, 事务重试预算 ${retryMs}ms)`);
    } catch (error) {
      console.error(`Failed to create Neo4j driver: ${(error as Error).message}`);
      this.driver = null;
    }
  }

  async close(): Promise<void> {
    if (this.driver) {
      await this.driver.close();
      console.log("Neo4j connection closed");
    }
  }

  get isConnected(): boolean {
    return this.isAvailable();
  }

  public getSession(): Session {
    this.ensureConnected();
    if (!this.driver) {
      throw new Error("Neo4j connection not available");
    }
    return this.driver.session();
  }

  isAvailable(): boolean {
    this.ensureConnected();
    if (this.driver === null) {
      this.lastProbeOk = false;
      this.lastProbeAt = Date.now();
      return false;
    }
    if (this.lastProbeOk !== null && Date.now() - this.lastProbeAt < Neo4jService.PROBE_TTL_MS) {
      return this.lastProbeOk;
    }
    this.maybeRefreshCacheAsync();
    return this.lastProbeOk ?? true;
  }

  async verifyAvailable(): Promise<boolean> {
    this.ensureConnected();
    if (this.driver === null) {
      this.lastProbeOk = false;
      this.lastProbeAt = Date.now();
      return false;
    }
    try {
      await this.driver.verifyConnectivity();
      this.lastProbeOk = true;
      this.lastProbeAt = Date.now();
      return true;
    } catch (err) {
      this.lastProbeOk = false;
      this.lastProbeAt = Date.now();
      console.warn(`Neo4j verifyConnectivity failed: ${(err as Error).message}`);
      return false;
    }
  }

  private maybeRefreshCacheAsync(): void {
    if (this.probing) return;
    if (this.driver === null) return;
    const now = Date.now();
    if (now - this.lastProbeAt < Neo4jService.PROBE_TTL_MS) return;
    this.probing = true;
    this.lastProbeAt = now;
    void this.driver
      .verifyConnectivity()
      .then(() => {
        this.lastProbeOk = true;
      })
      .catch((err: Error) => {
        this.lastProbeOk = false;
        console.warn(`Neo4j background probe failed: ${err.message}`);
      })
      .finally(() => {
        this.probing = false;
      });
  }

  private recordToObject<T = Record<string, unknown>>(record: Neo4jRecord): T {
    const obj: Record<string, unknown> = {};
    const keys = record.keys as string[];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      obj[key] = record.get(key);
    }
    return obj as T;
  }

  async executeRead<T = Record<string, unknown>>(
    cypher: string,
    params: Record<string, unknown> = {},
  ): Promise<T[]> {
    const session = this.getSession();
    try {
      const result = await session.executeRead((tx) => tx.run(cypher, params));
      return result.records.map((record) => this.recordToObject<T>(record));
    } finally {
      await session.close();
    }
  }

  async executeWrite(
    cypher: string,
    params: Record<string, unknown> = {},
  ): Promise<Result> {
    const session = this.getSession();
    try {
      return await session.executeWrite((tx) => tx.run(cypher, params));
    } finally {
      await session.close();
    }
  }

  async run(
    cypher: string,
    params: Record<string, unknown> = {},
  ): Promise<Result> {
    const session = this.getSession();
    try {
      return await session.run(cypher, params);
    } finally {
      await session.close();
    }
  }

  async vectorSearch(
    embedding: number[],
    limit: number = 10,
    threshold: number = 0.7,
  ): Promise<Array<Record<string, unknown>>> {
    return this.executeRead(
      `
      MATCH (n)
      WHERE n.embedding IS NOT NULL
      WITH n, gds.similarity.cosine(n.embedding, $embedding) AS score
      WHERE score > $threshold
      RETURN n, score
      ORDER BY score DESC
      LIMIT $limit
      `,
      { embedding, limit, threshold },
    );
  }

  async bm25Search(
    query: string,
    limit: number = 10,
  ): Promise<Array<Record<string, unknown>>> {
    return this.executeRead(
      `
      CALL db.index.fulltext.queryNodes('entityIndex', $query)
      YIELD node, score
      RETURN node, score
      ORDER BY score DESC
      LIMIT $limit
      `,
      { query, limit },
    );
  }

  async graphTraversal(
    seedIds: string[],
    hops: number = 1,
    limit: number = 50,
  ): Promise<Array<Record<string, unknown>>> {
    return this.executeRead(
      `
      MATCH (start)
      WHERE start.id IN $seedIds
      MATCH path = (start)-[*1..${hops}]-(neighbor)
      RETURN DISTINCT neighbor, relationships(path) AS rels
      LIMIT $limit
      `,
      { seedIds, limit },
    );
  }
}
