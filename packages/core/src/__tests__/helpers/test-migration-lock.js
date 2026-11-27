import { Pool } from "pg";

// Migration 110 creates/alters a cluster-wide role, so locks in target databases
// do not coordinate concurrent test runners that use separate databases.
const MIGRATION_LOCK_KEY = 915_027_411;

/** Run a test migration section while holding the shared PostgreSQL cluster lock. */
export async function withTestMigrationLock(run, connectionString = process.env.SKOOB_DATABASE_URL) {
  if (!connectionString?.trim()) return run();

  const control = new URL(connectionString.trim());
  control.pathname = "/postgres";
  control.searchParams.delete("options");
  const pool = new Pool({ connectionString: control.toString(), max: 1 });
  const client = await pool.connect();
  let acquired = false;
  let reusable = true;
  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [MIGRATION_LOCK_KEY]);
    acquired = true;
    return await run();
  } finally {
    if (acquired) {
      try {
        await client.query("SELECT pg_advisory_unlock($1::bigint)", [MIGRATION_LOCK_KEY]);
      } catch {
        // Destroy a session whose lock could not be released; closing it drops the lock.
        reusable = false;
      }
    }
    client.release(!reusable);
    await pool.end();
  }
}
