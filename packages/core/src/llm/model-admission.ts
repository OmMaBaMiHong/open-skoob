import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { getPool } from "../db/pool.js";
import { currentUserId } from "./credential-port.js";

interface Limits { global: number; user: number; provider: number; maxQueued: number }
interface Scope { user: string; provider: string }
interface Waiting { keys: string[]; start: () => void; cancel: () => void }

/** Bounded local waiting and short, leased database admission across processes. */
export class ModelAdmission {
  private readonly counts = new Map<string, number>();
  private readonly queue: Waiting[] = [];
  constructor(private readonly limits: Limits, private readonly pool?: Pool) {
    for (const key of ["global", "user", "provider"] as const) {
      if (!Number.isInteger(limits[key]) || limits[key] < 1) throw new Error(`Invalid model ${key} limit`);
    }
  }

  private limit(key: string): number {
    return key === "global" ? this.limits.global : key.startsWith("user:") ? this.limits.user : this.limits.provider;
  }
  private available(keys: string[]): boolean {
    return keys.every((key) => (this.counts.get(key) ?? 0) < this.limit(key));
  }
  private drain(): void {
    for (let i = 0; i < this.queue.length;) {
      const item = this.queue[i]!;
      if (!this.available(item.keys)) { i++; continue; }
      this.queue.splice(i, 1);
      item.start();
    }
  }

  async run<T>(scope: Scope, signal: AbortSignal | undefined, execute: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    const keys = ["global", `user:${scope.user}`, `provider:${scope.provider}`];
    await new Promise<void>((resolve, reject) => {
      const item: Waiting = {
        keys,
        start: () => {
          signal?.removeEventListener("abort", item.cancel);
          for (const key of keys) this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
          resolve();
        },
        cancel: () => {
          const index = this.queue.indexOf(item);
          if (index >= 0) this.queue.splice(index, 1);
          reject(signal?.reason ?? new Error("Model request cancelled"));
        },
      };
      if (this.available(keys)) { item.start(); return; }
      if (this.queue.length >= this.limits.maxQueued) {
        reject(new Error("模型服务繁忙，等待队列已满，请稍后重试"));
        return;
      }
      this.queue.push(item);
      signal?.addEventListener("abort", item.cancel, { once: true });
    });

    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const id = randomUUID();
    let claimed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let renewing: Promise<void> | undefined;
    try {
      combined.throwIfAborted();
      if (this.pool) {
        while (!(claimed = await this.claim(id, keys))) {
          await delay(250 + Math.random() * 250, undefined, { signal: combined });
        }
        heartbeat = setInterval(() => {
          if (renewing) return;
          renewing = this.pool!.query(
            "UPDATE model_call_leases SET expires_at = now() + interval '2 minutes' WHERE slug = $1 AND expires_at > now()",
            [id],
          ).then((result) => {
            if (result.rowCount !== 1) controller.abort(new Error("Model execution lease lost"));
          }).catch((error: unknown) => { controller.abort(error); }).finally(() => { renewing = undefined; });
        }, 30_000);
        heartbeat.unref?.();
      }
      combined.throwIfAborted();
      return await execute(combined);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      await renewing;
      if (claimed) await this.pool!.query("DELETE FROM model_call_leases WHERE slug = $1", [id]).catch(() => undefined);
      for (const key of keys) {
        const remaining = (this.counts.get(key) ?? 1) - 1;
        if (remaining) this.counts.set(key, remaining);
        else this.counts.delete(key);
      }
      this.drain();
    }
  }

  private async claim(id: string, keys: string[]): Promise<boolean> {
    const client = await this.pool!.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(728193642)");
      await client.query("DELETE FROM model_call_leases WHERE expires_at <= now()");
      const result = await client.query<{ scope: string; count: string }>(
        "SELECT unnest(scopes) AS scope, count(*)::text FROM model_call_leases WHERE scopes && $1::text[] GROUP BY scope", [keys],
      );
      const full = result.rows.some((row) => keys.includes(row.scope) && Number(row.count) >= this.limit(row.scope));
      if (!full) await client.query(
        "INSERT INTO model_call_leases (slug, scopes, expires_at) VALUES ($1, $2, now() + interval '2 minutes')", [id, keys],
      );
      await client.query("COMMIT");
      return !full;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
}

const shared = new WeakMap<Pool, ModelAdmission>();
let local: ModelAdmission | undefined;
export function withModelAdmission<T>(provider: string, signal: AbortSignal | undefined, execute: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const pool = getPool();
  let gate = pool ? shared.get(pool) : local;
  if (!gate) {
    gate = new ModelAdmission({
      global: Number(process.env.SKOOB_MODEL_CONCURRENCY ?? 16),
      // 与中转站用户默认并发（default_concurrency=5）对齐：超出的请求在 Skoob 侧排队，
      // 而不是发出去吃 429 —— 写正文等流式调用遇 429 会直接判步骤失败（9-23 第 2 章 7 次）。
      user: Number(process.env.SKOOB_MODEL_USER_CONCURRENCY ?? 5),
      provider: Number(process.env.SKOOB_MODEL_PROVIDER_CONCURRENCY ?? 8),
      maxQueued: 128,
    }, pool ?? undefined);
    if (pool) shared.set(pool, gate);
    else local = gate;
  }
  return gate.run({ user: currentUserId() ?? "system", provider }, signal, execute);
}
