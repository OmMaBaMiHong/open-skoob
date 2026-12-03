import { randomUUID } from "node:crypto";
import type { DatabaseConnection, DatabasePool } from "@skoob/core/db";

export const GENERAL_EVENT_CHANNEL = "skoob_general_events";
const MAX_LIVE_NOTIFY_BYTES = 7_000;

export type LiveGeneralEvent =
  | { kind: "message"; runId: string; messageId: string; text: string; sender?: { id: string; name: string; avatar?: string } }
  | { kind: "status"; runId: string; summary: string }
  | { kind: "tool"; runId: string; callId: string; name: string; label: string; summary: string }
  | { kind: "thinking"; runId: string; text: string; delta?: string }
  | { kind: "work_team"; teamId: string; taskId: string; status: string; summary: string; role?: string; childSessionId?: string };

interface ListenerEntry {
  wake: (attachments: boolean, live?: LiveGeneralEvent) => void;
}

/** Shared wakeups + low-latency ephemeral live events, keyed by owner AND session.
 * PG remains the authoritative replay source; live events never mutate durable cursors. */
export class GeneralEventRelay {
  private readonly instanceId = randomUUID();
  private readonly listeners = new Map<string, Set<ListenerEntry>>();
  private connection?: DatabaseConnection;
  private releaseConnection?: () => void;
  private connecting?: Promise<void>;
  private retry?: ReturnType<typeof setInterval>;
  private closed = false;
  constructor(private readonly pool: DatabasePool) {}
  private key(owner: string, session: string) { return JSON.stringify([owner, session]); }

  /** Broadcast ephemeral streaming updates (text/thinking/heartbeat/tool progress) without PG table writes. */
  publishLive(owner: string, session: string, live: LiveGeneralEvent): void {
    const targets = this.listeners.get(this.key(owner, session));
    if (targets) {
      for (const entry of targets) entry.wake(false, live);
    }
    const payload = JSON.stringify({ i: this.instanceId, kind: "live", owner, session, live });
    if (Buffer.byteLength(payload) <= MAX_LIVE_NOTIFY_BYTES) {
      void this.pool.query("SELECT pg_notify($1, $2)", [GENERAL_EVENT_CHANNEL, payload]).catch(() => undefined);
    }
  }

  async subscribe(owner: string, session: string) {
    this.closed = false;
    const key = this.key(owner, session);
    let pending = true, attachments = true, wake: (() => void) | undefined, closed = false;
    let replay = true, lastReplay = Date.now();
    const liveQueue: LiveGeneralEvent[] = [];
    const entry: ListenerEntry = {
      wake: (changed, live) => {
        if (!live) replay = true;
        if (live) {
          // Coalesce consecutive ephemeral frames of the same kind+target to avoid backpressure buildup.
          const last = liveQueue.at(-1);
          if (last && last.kind === live.kind
            && ((live.kind === "status" && last.kind === "status" && last.runId === live.runId)
              || (live.kind === "message" && last.kind === "message" && last.runId === live.runId && last.messageId === live.messageId)
              || (live.kind === "tool" && last.kind === "tool" && last.runId === live.runId && last.callId === live.callId)
              || (live.kind === "work_team" && last.kind === "work_team" && last.taskId === live.taskId))) {
            liveQueue[liveQueue.length - 1] = live;
          } else {
            if (liveQueue.length >= 64) liveQueue.shift();
            liveQueue.push(live);
          }
        }
        pending = true; attachments ||= changed; wake?.();
      },
    };
    const listeners = this.listeners.get(key) ?? new Set<ListenerEntry>();
    listeners.add(entry); this.listeners.set(key, listeners);
    if (!this.retry) {
      this.retry = setInterval(() => { void this.connect().catch(() => undefined); }, 30_000);
      this.retry.unref();
    }
    await this.connect().catch(() => undefined);
    return {
      takeReplay: () => {
        if (!replay && Date.now() - lastReplay < 30_000) return false;
        replay = false;
        lastReplay = Date.now();
        return true;
      },
      takeAttachments: () => { const changed = attachments; attachments = false; return changed; },
      takeLiveEvents: () => liveQueue.splice(0, liveQueue.length),
      wait: (signal: AbortSignal) => new Promise<void>(resolve => {
        if (pending || liveQueue.length > 0 || signal.aborted || closed) { pending = false; resolve(); return; }
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); wake = undefined; pending = false; resolve(); };
        // Lost notifications or LISTEN reconnects cannot strand committed work.
        const timer = setTimeout(() => { replay = true; attachments = true; done(); }, 30_000);
        wake = done; signal.addEventListener("abort", done, { once: true });
      }),
      close: () => {
        closed = true; wake?.(); listeners.delete(entry);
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
          if (data.kind === "live") {
            if (data.i === this.instanceId || !data.live) return;
            for (const entry of this.listeners.get(this.key(data.owner, data.session)) ?? []) entry.wake(false, data.live as LiveGeneralEvent);
            return;
          }
          for (const entry of this.listeners.get(this.key(data.owner, data.session)) ?? []) entry.wake(data.kind === "attachment");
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
  private wakeAll() { for (const listeners of this.listeners.values()) for (const entry of listeners) entry.wake(true); }
  close() {
    this.closed = true;
    if (this.retry) clearInterval(this.retry);
    this.retry = undefined;
    this.wakeAll();
    this.releaseConnection?.();
  }
}
