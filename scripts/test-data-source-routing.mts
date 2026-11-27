/** Uses the configured local test database, with one rollback-only transaction.
 * No schema reset, secondary database, live worker, model call or paid task. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { createRequire } from "node:module";
import { GeneralAgentStore } from "../packages/core/src/db/general-agent-store.js";
import { PgWorkflowEventStore } from "../packages/core/src/workflow/pg-event-store.js";

const require = createRequire(new URL("../packages/core/package.json", import.meta.url));
const { Client } = require("pg");
const env = parseEnv(await readFile(new URL("../.env", import.meta.url), "utf8"));
const target = new URL(env.SKOOB_DATABASE_URL!);
assert(["127.0.0.1", "localhost", "::1"].includes(target.hostname), "This regression uses the existing local test DB only");
const client = new Client({ connectionString: target.href });
await client.connect();
await client.query("BEGIN");
let count = 0;
function hostPool(host: string): any {
  const query = async (sql: string, values?: unknown[]) => {
    if (sql.startsWith("BEGIN")) return client.query("SAVEPOINT datasource_test");
    if (sql === "COMMIT") return client.query("RELEASE SAVEPOINT datasource_test");
    if (sql === "ROLLBACK") return client.query("ROLLBACK TO SAVEPOINT datasource_test");
    await client.query("SELECT set_config('skoob.execution_host',$1,true)", [host]);
    return client.query(sql, values);
  };
  return { query, connect: async () => ({ query, release() {} }) };
}
try {
  const migrationApplied = await client.query("SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='agent_run' AND column_name='execution_host'");
  if (!migrationApplied.rowCount) await client.query(await readFile(new URL("../packages/core/src/db/migrations/160_execution_host.sql", import.meta.url), "utf8"));
  const shared = new GeneralAgentStore(hostPool("shared"));
  const local = new GeneralAgentStore(hostPool("dev:routing-test"));
  const owner = `datasource-test-${randomUUID()}`;
  const { sessionId } = await shared.createSession(owner, randomUUID());
  const message = () => ({ messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "数据源执行位置回归" }],
    model: { service: "fixture", model: "no-model-call" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  const first = await shared.submitMessage(owner, message());
  assert(await shared.claimRun(first.runId, "shared-worker", 60_000));
  const second = await local.submitMessage(owner, message());
  assert.notEqual(second.runId, first.runId, "A local message must not steer the active cloud run"); count++;
  assert.equal(await shared.claimRun(second.runId, "shared-worker", 60_000), null); count++;
  assert.equal((await shared.listRunnableRuns()).includes(second.runId), false); count++;
  await client.query("UPDATE agent_run SET status='succeeded',lease_owner=NULL,lease_until=NULL WHERE slug=$1", [first.runId]);
  assert((await local.listRunnableRuns()).includes(second.runId));
  assert(await local.claimRun(second.runId, "local-worker", 60_000)); count++;
  // An expired local worker must be recovered only by its own execution host.
  await client.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [second.runId]);
  await shared.recoverExpiredRuns();
  assert.equal((await client.query("SELECT status FROM agent_run WHERE slug=$1", [second.runId])).rows[0].status, "running"); count++;
  await local.recoverExpiredRuns();
  assert.equal((await client.query("SELECT status FROM agent_run WHERE slug=$1", [second.runId])).rows[0].status, "queued"); count++;

  const cloudFlows = new PgWorkflowEventStore({ pool: hostPool("shared") });
  const localFlows = new PgWorkflowEventStore({ pool: hostPool("dev:routing-test") });
  await cloudFlows.migrate();
  const workflowId = `datasource-workflow-${randomUUID()}`;
  await hostPool("shared").query("INSERT INTO workflow_streams(workflow_id,version,status) VALUES($1,1,'queued')", [workflowId]);
  assert(await cloudFlows.claim(workflowId, "cloud-worker", 60_000));
  assert.equal(await localFlows.bindExecutionHost(workflowId), false, "An active step must finish before host handoff"); count++;
  await cloudFlows.releaseLease(workflowId, "cloud-worker");
  assert(await localFlows.bindExecutionHost(workflowId)); count++;
  assert.equal(await cloudFlows.claim(workflowId, "cloud-worker", 60_000), false); count++;
  assert.equal((await cloudFlows.listRunnableWorkflowIds()).includes(workflowId), false); count++;
  assert((await localFlows.listRunnableWorkflowIds()).includes(workflowId));
  assert(await localFlows.claim(workflowId, "local-worker", 60_000)); count++;
  const before = await cloudFlows.version(workflowId);
  assert.deepEqual(await cloudFlows.append(workflowId, before, [{ type: "workflow.resumed", data: {} }], { currentHostOnly: true }), []);
  assert.equal(await cloudFlows.version(workflowId), before, "Stale background resume must not mutate the new host's workflow"); count++;
  assert(await local.claimRun(second.runId, "local-worker", 60_000));
  await client.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [second.runId]);
  const third = await shared.submitMessage(owner, message());
  await shared.recoverExpiredRuns();
  const recovered = (await client.query("SELECT status,execution_host FROM agent_run WHERE slug=$1", [second.runId])).rows[0];
  assert.equal(recovered.status, "queued");
  assert.equal(recovered.execution_host, "dev:routing-test");
  assert(await shared.claimRun(third.runId, "shared-worker", 60_000), "An expired foreign lease must not block this session forever"); count++;
  console.log(`PASS: ${count} execution routing assertions; all fixture data rolled back`);
} finally {
  await client.query("ROLLBACK");
  await client.end();
}
