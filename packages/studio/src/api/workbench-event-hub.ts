import { requirePool, isEmbeddedDatabase, onEmbeddedNotification, readWorkbenchEvents, type DatabasePool, type DatabaseConnection, type WorkbenchEvent } from "@skoob/core/db";

/** One LISTEN connection per Web instance, shared by every browser. */
export class WorkbenchEventHub {
  private readonly watchers = new Map<string, Set<() => void>>();
  private readonly reads = new Map<string, Promise<WorkbenchEvent[]>>();
  private connection?: DatabaseConnection;
  private readonly released = new WeakSet<DatabaseConnection>();
  private release(client: DatabaseConnection): void {
    if (this.released.has(client)) return;
    this.released.add(client); client.release(true);
  }
  private connecting?: Promise<void>;
  /** 内嵌库收不到跨连接的 NOTIFY，改订进程内通知（见 core local-database.ts）。 */
  private unsubscribeEmbedded?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly pool: DatabasePool) {}

  private async connect(): Promise<void> {
    if (this.connection || this.unsubscribeEmbedded) return;
    if (isEmbeddedDatabase()) {
      this.unsubscribeEmbedded = onEmbeddedNotification("skoob_workbench", bookId => this.notify(bookId));
      return;
    }
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const client = await this.pool.connect();
      client.on("error", () => {
        if (this.connection === client) this.connection = undefined;
        this.release(client);
      });
      client.on("notification", (message) => {
        if (message.channel === "skoob_workbench" && message.payload) this.notify(message.payload);
      });
      try { await client.query("LISTEN skoob_workbench"); this.connection = client; }
      catch (error) { this.release(client); throw error; }
    })().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }
  private notify(bookId: string): void {
    for (const wake of this.watchers.get(bookId) ?? []) wake();
  }
  async watch(bookId: string, wake: () => void): Promise<() => void> {
    await this.connect();
    let group = this.watchers.get(bookId);
    if (!group) { group = new Set(); this.watchers.set(bookId, group); }
    group.add(wake);
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.connect().catch(() => undefined);
        // Low-frequency reconciliation handles a lost database notification.
        for (const book of this.watchers.keys()) this.notify(book);
      }, 30_000);
      this.timer.unref?.();
    }
    return () => {
      group!.delete(wake);
      if (!group!.size) this.watchers.delete(bookId);
      if (!this.watchers.size) this.close();
    };
  }
  read(bookId: string, after: number): Promise<WorkbenchEvent[]> {
    const key = `${bookId}:${after}`;
    const existing = this.reads.get(key);
    if (existing) return existing;
    const pending = readWorkbenchEvents(this.pool, bookId, after).finally(() => { this.reads.delete(key); });
    this.reads.set(key, pending);
    return pending;
  }
  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribeEmbedded?.();
    this.unsubscribeEmbedded = undefined;
    const client = this.connection;
    this.connection = undefined;
    if (client) this.release(client);
  }
}

const sharedHubs = new WeakMap<DatabasePool, WorkbenchEventHub>();
/** HTTP streams and optional index control share the existing notification connection. */
export function sharedWorkbenchEventHub(pool: DatabasePool = requirePool()): WorkbenchEventHub {
  let hub = sharedHubs.get(pool);
  if (!hub) { hub = new WorkbenchEventHub(pool); sharedHubs.set(pool, hub); }
  return hub;
}
