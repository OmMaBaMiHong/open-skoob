/**
 * 书事件跨实例中继（多人共创 3d）。
 *
 * 实时广播只推给本进程上的 SSE 连接；多实例部署时，共创者 A 连在实例 1、B 连在实例 2，
 * A 触发的编剧室变化 B 就看不到。持久事件（chat:round、creation-loop:advanced）已经走
 * workbench outbox（PG）跨实例；这里补上**带书 id、低频**的实时事件，经 PG LISTEN/NOTIFY
 * 转给其他实例（不新增容器）。
 *
 * 不中继逐字流（theater:delta、draft:delta 这类）：量太大，丢了也只是观感。
 * NOTIFY 负载上限约 8KB，超了就不中继（接收方下一次刷新照样拿得到）。
 */
import { randomUUID } from "node:crypto";
import type { DatabaseConnection, DatabasePool } from "@skoob/core/db";

export const RELAY_CHANNEL = "skoob_book_events";

/** 会跨实例中继的事件：带 bookId、低频、观感之外还有意义。 */
export const RELAY_EVENTS: ReadonlySet<string> = new Set([
  "room:gate", "theater:message", "theater:speaking-end",
  "creation-loop:reviewed", "creation-loop:completed", "creation-loop:error",
  "craft:active", "book:deleted",
]);

const MAX_PAYLOAD = 7_500;

export type LocalDelivery = (event: string, data: unknown, audience: string | null) => void;

export class BookEventRelay {
  readonly instanceId = randomUUID();
  private connection?: DatabaseConnection;
  private deliver?: LocalDelivery;
  private retry?: ReturnType<typeof setInterval>;

  constructor(private readonly pool: DatabasePool) {}

  /** 本实例广播了一条事件：符合条件就发给其他实例。 */
  publish(event: string, data: unknown, audience: string | null): void {
    if (!this.deliver || !RELAY_EVENTS.has(event)) return;
    const bookId = (data as { bookId?: unknown } | null)?.bookId;
    if (typeof bookId !== "string" || !bookId) return;
    let payload: string;
    try { payload = JSON.stringify({ i: this.instanceId, e: event, d: data, a: audience }); }
    catch { return; }
    if (Buffer.byteLength(payload) > MAX_PAYLOAD) return;
    void this.pool.query("SELECT pg_notify($1, $2)", [RELAY_CHANNEL, payload]).catch(() => undefined);
  }

  /** 接收其他实例的事件，交给本进程的订阅者。 */
  async start(deliver: LocalDelivery): Promise<void> {
    this.deliver = deliver;
    await this.connect().catch(() => undefined);
    // 连接断了定期重连（丢掉的通知不补：持久事件有 outbox，其余下一次刷新会拿到）。
    this.retry = setInterval(() => { void this.connect().catch(() => undefined); }, 30_000);
    this.retry.unref?.();
  }

  private async connect(): Promise<void> {
    if (this.connection) return;
    const client = await this.pool.connect();
    client.on("error", () => {
      if (this.connection === client) this.connection = undefined;
      client.release(true);
    });
    client.on("notification", (message) => {
      if (message.channel !== RELAY_CHANNEL || !message.payload) return;
      try {
        const parsed = JSON.parse(message.payload) as { i?: string; e?: string; d?: unknown; a?: string | null };
        if (parsed.i === this.instanceId || typeof parsed.e !== "string") return;
        this.deliver?.(parsed.e, parsed.d, parsed.a ?? null);
      } catch { /* 坏负载跳过 */ }
    });
    try { await client.query(`LISTEN ${RELAY_CHANNEL}`); this.connection = client; }
    catch (error) { client.release(true); throw error; }
  }

  close(): void {
    if (this.retry) clearInterval(this.retry);
    this.retry = undefined;
    this.deliver = undefined;
    const client = this.connection;
    this.connection = undefined;
    client?.release(true);
  }
}
