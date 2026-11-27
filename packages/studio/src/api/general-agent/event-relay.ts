import type { DatabaseConnection, DatabasePool } from "@skoob/core/db";

export const GENERAL_EVENT_CHANNEL = "skoob_general_events";
/** Shared wakeups, keyed by owner AND session. PG remains the replay source.
 * Subscribe before reading: writes during replay leave a pending wakeup. */
export class GeneralEventRelay {
  private readonly listeners = new Map<string, Set<(attachments: boolean) => void>>();
  private connection?: DatabaseConnection;
  private releaseConnection?: () => void;
  private connecting?: Promise<void>;
  private retry?: ReturnType<typeof setInterval>;
  private closed = false;
  constructor(private readonly pool: DatabasePool) {}
  private key(owner: string, session: string) { return JSON.stringify([owner, session]); }
  async subscribe(owner: string, session: string) {
    this.closed = false;
    const key = this.key(owner, session);
    let pending = true, attachments = true, wake: (() => void) | undefined, closed = false;
    const listener = (changed: boolean) => { pending = true; attachments ||= changed; wake?.(); };
    const listeners = this.listeners.get(key) ?? new Set();
    listeners.add(listener); this.listeners.set(key, listeners);
    if (!this.retry) {
      this.retry = setInterval(() => { void this.connect().catch(() => undefined); }, 30_000);
      this.retry.unref();
    }
    await this.connect().catch(() => undefined);
    return {
      takeAttachments: () => { const changed = attachments; attachments = false; return changed; },
      wait: (signal: AbortSignal) => new Promise<void>(resolve => {
        if (pending || signal.aborted || closed) { pending = false; resolve(); return; }
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); wake = undefined; pending = false; resolve(); };
        // Lost notifications or LISTEN reconnects cannot strand committed work.
        const timer = setTimeout(() => { attachments = true; done(); }, 30_000);
        wake = done; signal.addEventListener("abort", done, { once: true });
      }),
      close: () => {
        closed = true; wake?.(); listeners.delete(listener);
        if (!listeners.size) this.listeners.delete(key);
        if (!this.listeners.size) this.close();
      },
    };
  }
  private connect(): Promise<void> {
    if (this.connection || this.closed) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const client = await this.pool.connect();
      let released = false;
      const release = () => {
        if (released) return; released = true;
        if (this.connection === client) { this.connection = undefined; this.releaseConnection = undefined; }
        client.release(true);
      };
      client.on("error", () => { release(); this.wakeAll(); });
      client.on("notification", message => {
        if (message.channel !== GENERAL_EVENT_CHANNEL || !message.payload) return;
        try {
          const data = JSON.parse(message.payload);
          if (typeof data.owner !== "string" || typeof data.session !== "string") return;
          for (const listener of this.listeners.get(this.key(data.owner, data.session)) ?? []) listener(data.kind === "attachment");
        } catch { /* Notifications are hints; authenticated event reads remain authoritative. */ }
      });
      try {
        await client.query(`LISTEN ${GENERAL_EVENT_CHANNEL}`);
        if (this.closed || released) { release(); return; }
        this.connection = client; this.releaseConnection = release; this.wakeAll();
      } catch (error) { release(); throw error; }
    })().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }
  private wakeAll() { for (const listeners of this.listeners.values()) for (const listener of listeners) listener(true); }
  close() {
    this.closed = true;
    if (this.retry) clearInterval(this.retry);
    this.retry = undefined;
    this.wakeAll();
    this.releaseConnection?.();
  }
}
