import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { inspectMemoryStorage } from "@skoob/memory/storage/governance";

const env = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(env)) process.loadEnvFile(env);
if (!process.env.SKOOB_DATABASE_URL) throw new Error("SKOOB_DATABASE_URL is required for the read-only storage report");
const pool = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL, max: 1 });
const client = await pool.connect();
try {
  await client.query("BEGIN READ ONLY");
  await client.query("SET LOCAL statement_timeout='15s'");
  if (process.env.SKOOB_DB_SCHEMA) {
    await client.query("SELECT set_config('search_path',quote_ident($1),true)", [process.env.SKOOB_DB_SCHEMA]);
  }
  const report = await inspectMemoryStorage(async (sql, params) => (await client.query(sql, params)).rows);
  await client.query("COMMIT");
  console.log(JSON.stringify(report, null, 2));
} finally {
  await client.query("ROLLBACK").catch(() => undefined);
  client.release();
  await pool.end();
}
