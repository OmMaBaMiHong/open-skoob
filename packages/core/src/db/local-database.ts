/**
 * 本地客户端的内嵌数据库：PGlite（WASM 里跑的 Postgres）+ 自带的线协议多路复用。
 *
 * 为什么走 socket 而不是直接把 PGlite 对象塞给业务代码：全仓的数据层都是
 * `pg` 的 Pool / Client（事务、专用锁连接、LISTEN），PGlite 只要能说 Postgres
 * 线协议，这些代码一行不改就能跑在用户电脑上——迁移、SQL、约束都沿用云端那套。
 *
 * PGlite 本身只有**一个会话**，这里在前面做多路复用，规则两条：
 *   - 一个连接的一整批扩展协议消息（Parse/Bind/Describe/Execute 直到 Sync，或一条简单查询）
 *     整体执行，中间不插别人的消息——匿名语句/portal 是会话级的，被插队就会执行到
 *     别人的语句（实测 pglite-socket 按单条消息排队，报 portal "" does not exist）；
 *   - 某个连接开着事务时，别的连接排队等它提交或回滚；它断开时自动回滚。
 *
 * 由此仍有两点与真 Postgres 不同，调用方要知道：
 *   1. 会话级 advisory lock 对所有连接可重入，起不到互斥作用——
 *      见 {@link tryHoldProcessLock}，本地模式改用进程内锁。
 *   2. 一个连接的事务里再去别的连接上查询，会等到事务结束——也就是卡死。
 *      业务代码在事务里只能用事务自己的那个 client。
 */
import { mkdir } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket } from "node:net";

export interface LocalDatabase {
  /** 指向内嵌库的连接串，可直接赋给 SKOOB_DATABASE_URL。 */
  readonly url: string;
  stop(): Promise<void>;
}

export interface LocalDatabaseOptions {
  /** 数据目录；不存在就建。传 `memory://` 用纯内存库（测试用）。 */
  readonly dataDir: string;
  /** 监听端口，默认 0 = 系统分配。只绑 127.0.0.1，不对外。 */
  readonly port?: number;
}

interface Session {
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
  execProtocolRawStream(message: Uint8Array, options: { onRawData: (data: Uint8Array) => void }): Promise<unknown>;
  isInTransaction(): boolean;
  exec(sql: string): Promise<unknown>;
}

const SSL_REQUEST = 80877103;
const CANCEL_REQUEST = 80877102;
const PROTOCOL_3 = 196608;
/** 到这些消息为止算一批：Sync、简单查询、Flush（客户端在等回包）、COPY 结束/失败。 */
const BATCH_END = new Set(["S", "Q", "H", "c", "f"].map(c => c.charCodeAt(0)));
const TERMINATE = "X".charCodeAt(0);

interface Job { readonly conn: Socket; readonly batch: Uint8Array[] }

/** 单会话调度：先来先做；有连接开着事务时只做它的。 */
class SessionScheduler {
  private queue: Job[] = [];
  private owner: Socket | null = null;
  private running = false;
  constructor(private readonly db: Session) {}

  submit(job: Job): void { this.queue.push(job); void this.pump(); }

  async release(conn: Socket): Promise<void> {
    this.queue = this.queue.filter(job => job.conn !== conn);
    if (this.owner === conn) {
      // 连接带着没提交的事务断开：回滚，别让整个库一直被它占着
      // exec 自己拿会话锁（套在 runExclusive 里会自锁），和 pump 里的执行天然串行
      if (this.db.isInTransaction()) await this.db.exec("ROLLBACK").catch(() => undefined);
      this.owner = null;
    }
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const at = this.owner ? this.queue.findIndex(job => job.conn === this.owner) : 0;
        if (at < 0 || this.queue.length === 0) break;
        const [job] = this.queue.splice(at, 1);
        try {
          await this.db.runExclusive(async () => {
            for (const message of job!.batch) {
              // PGlite reuses WASM memory before a backpressured socket finishes sending it.
              await this.db.execProtocolRawStream(message, { onRawData: data => { if (job!.conn.writable) job!.conn.write(Buffer.from(data)); } });
            }
          });
        } catch {
          // 协议层异常（不是 SQL 错误——那个会正常回 ErrorResponse）：断开这个连接，不影响别人
          job!.conn.destroy();
        }
        this.owner = this.db.isInTransaction() ? job!.conn : null;
      }
    } finally {
      this.running = false;
    }
  }
}

function serve(scheduler: SessionScheduler, conn: Socket): void {
  let buffer: Buffer = Buffer.alloc(0);
  let buffered = 0;
  let batch: Uint8Array[] = [];
  let started = false;
  conn.setNoDelay(true);
  conn.on("data", chunk => {
    // Grow geometrically: sync parameters span many packets and must not be recopied on every chunk.
    if (buffer.length < buffered + chunk.length) {
      const next = Buffer.allocUnsafe(Math.max(buffered + chunk.length, buffer.length * 2));
      buffer.copy(next, 0, 0, buffered);
      buffer = next;
    }
    (chunk as Buffer).copy(buffer, buffered);
    buffered += chunk.length;
    let offset = 0;
    try {
      for (;;) {
        if (!started) {
          // 启动阶段的消息没有类型字节：长度 + 协议号/请求码
          if (buffered - offset < 8) return;
          const length = buffer.readInt32BE(offset);
          const code = buffer.readInt32BE(offset + 4);
          if (buffered - offset < length) return;
          const message = buffer.subarray(offset, offset + length);
          offset += length;
          if (code === SSL_REQUEST) { conn.write("N"); continue; }
          if (code === CANCEL_REQUEST) { conn.end(); return; }
          if (code !== PROTOCOL_3) { conn.destroy(); return; }
          started = true;
          scheduler.submit({ conn, batch: [new Uint8Array(message)] });
          continue;
        }
        if (buffered - offset < 5) return;
        const length = 1 + buffer.readInt32BE(offset + 1);
        if (buffered - offset < length) return;
        const type = buffer[offset]!;
        const message = buffer.subarray(offset, offset + length);
        offset += length;
        if (type === TERMINATE) { conn.end(); return; }
        batch.push(new Uint8Array(message));
        if (BATCH_END.has(type)) { scheduler.submit({ conn, batch }); batch = []; }
      }
    } finally {
      if (offset === buffered) { buffer = Buffer.alloc(0); buffered = 0; }
      else if (offset) { buffer.copyWithin(0, offset, buffered); buffered -= offset; }
    }
  });
  const close = () => { void scheduler.release(conn); };
  conn.once("close", close);
  conn.on("error", () => conn.destroy());
}

export async function startLocalDatabase(options: LocalDatabaseOptions): Promise<LocalDatabase> {
  // 动态 import：云端部署不装 PGlite 也能加载 core/db。
  const { PGlite } = await import("@electric-sql/pglite");
  const memory = options.dataDir.startsWith("memory://");
  if (!memory) await mkdir(options.dataDir, { recursive: true });
  const db = await PGlite.create(options.dataDir);
  const scheduler = new SessionScheduler(db as unknown as Session);
  const connections = new Set<Socket>();
  const server = createServer(conn => {
    connections.add(conn);
    conn.once("close", () => connections.delete(conn));
    serve(scheduler, conn);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  let stopped = false;
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      for (const conn of connections) conn.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await db.close().catch(() => undefined);
    },
  };
}

/** 当前进程连的是不是内嵌库（单会话）。由本地模式启动时设置。 */
export function isEmbeddedDatabase(): boolean {
  return process.env.SKOOB_DATABASE_EMBEDDED === "1";
}

const heldLocks = new Set<string>();

/** Read the same embedded executor registry without taking or releasing a lease. */
export function isProcessLockHeld(key: string): boolean { return heldLocks.has(key); }

/**
 * 进程内的"会话锁"，给内嵌库用（原因见文件头第 1 点）。
 * 本地客户端只有一个后端进程，进程内互斥就是全部互斥。
 * 拿到返回释放函数（可重复调用），被占用返回 null。
 */
export function tryHoldProcessLock(key: string): (() => void) | null {
  if (heldLocks.has(key)) return null;
  heldLocks.add(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    heldLocks.delete(key);
  };
}

/** 内嵌库只有一个会话，会话锁不互斥，改用进程内锁。 */
export function processLease(key: string): { signal: AbortSignal; release: () => Promise<void> } | null {
  const release = tryHoldProcessLock(key);
  if (!release) return null;
  return { signal: new AbortController().signal, release: async () => release() };
}

/*
 * 进程内通知（替代单会话下收不到的 LISTEN/NOTIFY）。
 *
 * pglite-socket 把通知只回给发 NOTIFY 的那个连接，别的连接上的 LISTEN 永远
 * 收不到（实测）。本地客户端只有一个后端进程，写入方在 pg_notify 之外再发一份
 * 进程内通知即可。写入方往往还在事务里——这不要紧：收到通知的一方去读库时，
 * 查询会排在那个事务后面，读到的一定是提交后的数据。
 */
type NotificationListener = (payload: string) => void;
const notificationListeners = new Map<string, Set<NotificationListener>>();

export function embeddedNotify(channel: string, payload: string): void {
  for (const listener of notificationListeners.get(channel) ?? []) {
    try { listener(payload); } catch { /* 一个订阅方出错不影响别的 */ }
  }
}

export function onEmbeddedNotification(channel: string, listener: NotificationListener): () => void {
  let group = notificationListeners.get(channel);
  if (!group) { group = new Set(); notificationListeners.set(channel, group); }
  group.add(listener);
  return () => {
    group!.delete(listener);
    if (!group!.size) notificationListeners.delete(channel);
  };
}
