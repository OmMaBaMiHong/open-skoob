/** Cross-process delivery for book-scoped events using the existing PostgreSQL channel. */
import { randomUUID } from "node:crypto";
import type { DatabaseConnection, DatabasePool } from "@skoob/core/db";

export const RELAY_CHANNEL = "skoob_book_events";

export const RELAY_EVENTS: ReadonlySet<string> = new Set([
  "room:gate", "theater:message", "theater:speaking-end",
  "creation-loop:reviewed", "creation-loop:completed", "creation-loop:error",
  "chapter:thinking", "chapter:thinking-sync", "intent:thinking", "intent:thinking-sync",
  "creation-loop:text", "creation-loop:catalog", "creation-loop:activity", "craft:active", "book:deleted",
]);

const MAX_PAYLOAD = 7_500;

export type LocalDelivery = (event: string, data: unknown, audience: string | null) => void;

export class BookEventRelay {
  readonly instanceId = randomUUID();
  private connection?: DatabaseConnection;
  private deliver?: LocalDelivery;
  private retry?: ReturnType<typeof setInterval>;

  private publishingByLane = new Map<string, Promise<void>>();

  constructor(private readonly pool: DatabasePool) {}

  /** 本实例广播了一条事件：符合条件就发给其他实例。 */
  publish(event: string, data: unknown, audience: string | null): void {
    if (!this.deliver || !RELAY_EVENTS.has(event)) return;
    const { bookId, sessionId } = (data ?? {}) as { bookId?: unknown; sessionId?: unknown };
    if (event === "intent:thinking" || event === "intent:thinking-sync") {
      if (!audience || typeof sessionId !== "string" || !sessionId) return;
    } else if (typeof bookId !== "string" || !bookId) return;
    let payload: string;
    // Watched books use the durable outbox. Other live subscribers can refetch
    // the same saved catalog without shipping an entire planning batch.
    const message = event === "creation-loop:catalog" ? { bookId, reloadCatalog: true } : data;
    try { payload = JSON.stringify({ i: this.instanceId, e: event, d: message, a: audience }); }
    catch { return; }
    if (Buffer.byteLength(payload) > MAX_PAYLOAD) {
      const update = data as {stepId?: string; phase?: string; revision?: number; requestId?: string};
      if (event === "creation-loop:text" && update.stepId) {
        // NOTIFY is size-limited. This step's cumulative text is already durable.
        payload = JSON.stringify({i: this.instanceId, e: event, a: audience, d: {
          bookId, stepId: update.stepId, phase: update.phase, revision: update.revision, requestId: update.requestId, reloadText: true,
        }});
      } else return;
    }
    // Partition ordering per book/session & separate streaming deltas from control events
    // so one work's high-frequency stream cannot head-of-line block other works or state events.
    const isStreamEvent = event === "creation-loop:text" || event === "chapter:thinking" || event === "intent:thinking";
    const scopeKey = typeof bookId === "string" && bookId ? `book:${bookId}`
      : `session:${String(sessionId)}`;
    const lane = isStreamEvent ? `${scopeKey}:${event}` : `${scopeKey}:control`;
    const previous = this.publishingByLane.get(lane) ?? Promise.resolve();
    const next = previous.then(async () => {
      await this.pool.query("SELECT pg_notify($1, $2)", [RELAY_CHANNEL, payload]);
    }).catch(error => console.warn("[book-event-relay] publish failed", event, error instanceof Error ? error.message : String(error)))
      .finally(() => {
        if (this.publishingByLane.get(lane) === next) this.publishingByLane.delete(lane);
      });
    this.publishingByLane.set(lane, next);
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
