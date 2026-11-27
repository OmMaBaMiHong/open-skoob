import { Client } from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { IdSchema } from "../agent/general/contracts.js";
import { isEmbeddedDatabase, isProcessLockHeld, processLease } from "./local-database.js";
import { withSourceStoreSignal } from "./source-store.js";
import { queryStrict } from "./pool.js";

/** A dedicated PG connection owns the process-lifetime lock. It never occupies
 * the query pool that the running workflow itself needs to make progress. */
export async function claimDeconstructionExecution(slug: string): Promise<{ signal: AbortSignal; release: () => Promise<void> } | null> {
  return claimExecution(slug, "skoob:deconstruction");
}

async function claimExecution(slug: string, namespace: string): Promise<{ signal: AbortSignal; release: () => Promise<void> } | null> {
  IdSchema.parse(slug);
  if (isEmbeddedDatabase()) return processLease(`${namespace === "skoob:deconstruction" ? "deconstruction" : namespace}:${slug}`);
  const client = new Client({ connectionString: process.env.SKOOB_DATABASE_URL, connectionTimeoutMillis: 5000 });
  const stopped = new AbortController();
  client.on("error", () => stopped.abort("deconstruction_execution_lock_lost"));
  try {
    await client.connect();
    const result = await client.query("SELECT pg_try_advisory_lock(hashtext($1),hashtext($2)) AS claimed", [namespace, slug]);
    if (!result.rows[0]?.claimed) { await client.end(); return null; }
    let released = false;
    return { signal: stopped.signal, release: async () => {
      if (released) return; released = true;
      // Closing the connection atomically releases its advisory lock, also on crash.
      await client.end();
    } };
  } catch (error) { await client.end().catch(() => undefined); throw error; }
}

/** Separate from execution/deletion locks so dispatch can claim its executor while this request is locked. */
export async function withDeconstructionRequestLock<T>(key: string, signal: AbortSignal | undefined, execute: () => Promise<T>): Promise<T> {
  let lease;
  let waitMs = 100;
  while (!lease) {
    signal?.throwIfAborted();
    lease = await claimExecution(key, "skoob:deconstruction-request");
    if (!lease) { await delay(waitMs, undefined, { signal }); waitMs = Math.min(1000, waitMs * 2); }
  }
  try { signal?.throwIfAborted(); lease.signal.throwIfAborted(); return await withSourceStoreSignal(signal ? AbortSignal.any([signal, lease.signal]) : lease.signal, execute); }
  finally { await lease.release(); }
}

export async function isDeconstructionExecuting(slug: string): Promise<boolean> {
  IdSchema.parse(slug);
  if (isEmbeddedDatabase()) return isProcessLockHeld(`deconstruction:${slug}`);
  // pg_locks represents the two int32 advisory keys as unsigned OIDs (objsubid=2).
  // Inspect the actual holder; status polls must never compete with dispatch.
  // https://www.postgresql.org/docs/current/view-pg-locks.html
  const [row] = await queryStrict<{ executing: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_locks
    WHERE locktype='advisory' AND granted AND objsubid=2
      AND database=(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database())
      AND classid::bigint=(hashtext($1)::bigint & 4294967295)
      AND objid::bigint=(hashtext($2)::bigint & 4294967295)
  ) AS executing`, ["skoob:deconstruction", slug]);
  return row?.executing === true;
}
