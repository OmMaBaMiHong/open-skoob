import { Client } from "pg";
import { IdSchema } from "../agent/general/contracts.js";
import { isEmbeddedDatabase, processLease } from "./local-database.js";

/** Serializes only creation initialization/stop, not the long-running workflow.
 * A dedicated connection releases the lock on process death without using a pool slot. */
export async function claimGeneralCreationExecution(workflowId: string): Promise<{ signal: AbortSignal; release: () => Promise<void> } | null> {
  IdSchema.parse(workflowId);
  if (isEmbeddedDatabase()) return processLease(`general-creation:${workflowId}`);
  const client = new Client({ connectionString: process.env.SKOOB_DATABASE_URL, connectionTimeoutMillis: 5000 });
  const controller = new AbortController();
  client.on("error", () => controller.abort("creation_initialization_lock_lost"));
  try {
    await client.connect();
    const result = await client.query("SELECT pg_try_advisory_lock(hashtext('skoob:general-creation'),hashtext($1)) AS claimed", [workflowId]);
    if (!result.rows[0]?.claimed) { await client.end(); return null; }
    let released = false;
    return { signal: controller.signal, release: async () => {
      if (released) return;
      released = true; await client.end();
    } };
  } catch (error) { await client.end().catch(() => undefined); throw error; }
}
