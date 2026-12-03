import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { GeneralAgentStore } from "../db/general-agent-store.js";

let pool: Pool;
let store: GeneralAgentStore;
beforeAll(() => {
  const url = new URL(process.env.SKOOB_DATABASE_URL!);
  if (!url.searchParams.get("options")?.includes("search_path=")) throw new Error("Isolated schema required");
  pool = new Pool({ connectionString: url.toString() }); store = new GeneralAgentStore(pool);
});
afterAll(async () => { await pool?.end(); });
async function fixture() {
  const owner = `external-test-${randomUUID()}`;
  const { sessionId } = await store.createSession(owner, randomUUID());
  const input = { messageId: randomUUID(), sessionId, parts: [{ type: "text" as const, text: "拆书" }], model: { service: "fixture", model: "raw" },
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" as const };
  const { runId } = await store.submitMessage(owner, input);
  const lease = (await store.claimRun(runId, "worker", 60_000))!;
  await store.consumeInputs(lease);
  const call = await store.prepareTool(lease, { stepKey: "deconstruct-1", tool: "tianwang_deconstruct_source", input: {}, sideEffect: true });
  await store.startTool(lease, call.id);
  const task = { stepKey: "deconstruct-1", kind: "deconstruction", externalId: randomUUID(), resourceId: randomUUID(), metadata: { scope: "full" } };
  return { owner, sessionId, input, runId, lease, call, task };
}
const receipt = { content: [{ type: "text", text: "真实报告已就绪" }], details: { status: "succeeded", reportId: "verified-report" } };

it("records the external identity before dispatch and fences conflicting or stale writers", async () => {
  const f = await fixture();
  await store.recordExternalTask(f.lease, f.task);
  await store.recordExternalTask(f.lease, f.task);
  await expect(store.recordExternalTask(f.lease, { ...f.task, resourceId: "different" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  expect((await pool.query("SELECT external_id FROM agent_tool_call WHERE slug=$1", [f.call.id])).rows[0].external_id).toBe(f.task.externalId);
  await store.pauseRun(f.lease, "waiting_external", "拆书中");
  await expect(store.recordExternalTask(f.lease, f.task)).rejects.toMatchObject({ code: "LEASE_LOST" });
});

it("restores the initial explicit model and never borrows another owner's execution context", async () => {
  const f = await fixture();
  const model = { service: "chosen-service", model: "chosen-model:free" };
  await store.recordExternalTask(f.lease, { ...f.task, metadata: { model } });
  expect(await store.readExternalExecutionModel(f.owner, f.task.kind, f.task.resourceId)).toEqual(model);
  await expect(store.readExternalExecutionModel("stranger", f.task.kind, f.task.resourceId)).rejects.toMatchObject({ code: "EXECUTION_CONTEXT_MISSING" });
  const second = await fixture();
  await store.recordExternalTask(second.lease, { ...second.task, resourceId: f.task.resourceId, metadata: { model: { service: "other", model: "paid" } } });
  expect(await store.readExternalExecutionModel(f.owner, f.task.kind, f.task.resourceId)).toEqual(model);
});

it("recovers a dispatched call from its actual receipt without repeating the side effect", async () => {
  const f = await fixture(); await store.recordExternalTask(f.lease, f.task);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [f.runId]);
  await store.recoverExpiredRuns();
  const run = (await store.listExternalRuns()).find(row => row.id === f.runId)!;
  expect(run.status).toBe("interrupted");
  expect(await store.reconcileExternalTask(f.owner, f.runId, run.revision, f.task.stepKey, { state: "succeeded", receipt, summary: "报告就绪" })).toBe(true);
  const resumed = (await store.claimRun(f.runId, "recovered", 60_000))!;
  const saved = await store.prepareTool(resumed, { stepKey: f.task.stepKey, tool: "tianwang_deconstruct_source", input: {}, sideEffect: true });
  expect(saved.status).toBe("succeeded");
  expect(saved.receipt).toEqual({ ...receipt, details: { ...receipt.details, externalReconciled: true } });
  await expect(store.finishTool(f.lease, f.call.id, { status: "succeeded", receipt })).rejects.toMatchObject({ code: "LEASE_LOST" });
});

it("updates the existing paired tool result and rejects duplicate or cross-owner reconciliation", async () => {
  const f = await fixture(); await store.recordExternalTask(f.lease, f.task);
  await store.saveRunCheckpoint(f.lease, { messages: [{ role: "toolResult", toolCallId: f.task.stepKey, toolName: "tianwang_deconstruct_source", content: [], details: { status: "waiting_external" }, isError: false, timestamp: 1 }] });
  await store.finishTool(f.lease, f.call.id, { status: "succeeded", receipt: { details: { status: "waiting_external" } } });
  await store.pauseRun(f.lease, "waiting_external", "拆书中");
  const run = (await store.listExternalRuns()).find(row => row.id === f.runId)!;
  await expect(store.reconcileExternalTask("stranger", f.runId, run.revision, f.task.stepKey, { state: "succeeded", receipt, summary: "完成" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await store.reconcileExternalTask(f.owner, f.runId, run.revision, f.task.stepKey, { state: "succeeded", receipt, summary: "完成" })).toBe(true);
  expect(await store.reconcileExternalTask(f.owner, f.runId, run.revision, f.task.stepKey, { state: "succeeded", receipt, summary: "重复" })).toBe(false);
  const snapshot = await store.readSnapshot(f.owner, f.sessionId);
  expect(snapshot.runs[0]!.checkpoint.messages).toMatchObject([{ role: "toolResult", toolCallId: f.task.stepKey, ...receipt }]);
});

it("keeps external cancellation pending until the underlying job confirms it stopped", async () => {
  const f = await fixture(); await store.recordExternalTask(f.lease, f.task);
  await store.pauseRun(f.lease, "waiting_external", "拆书中");
  expect(await store.requestCancel(f.owner, f.runId)).toBe("cancelling");
  expect(await store.claimRun(f.runId, "late", 60_000)).toBeNull();
  let run = (await store.listExternalRuns()).find(row => row.id === f.runId)!;
  await store.reconcileExternalTask(f.owner, f.runId, run.revision, f.task.stepKey, { state: "running", summary: "正在停止拆书" });
  run = (await store.listExternalRuns()).find(row => row.id === f.runId)!;
  expect(run.status).toBe("cancelling");
  await store.reconcileExternalTask(f.owner, f.runId, run.revision, f.task.stepKey, { state: "cancelled", receipt, summary: "已停止" });
  expect((await store.readSnapshot(f.owner, f.sessionId)).runs[0]!.status).toBe("cancelled");
  expect(await store.claimRun(f.runId, "late", 60_000)).toBeNull();
});

it("allows another conversation turn while an older external job is stopping", async () => {
  const f = await fixture(); await store.recordExternalTask(f.lease, f.task);
  await store.pauseRun(f.lease, "waiting_external", "拆书中");
  const next = await store.submitMessage(f.owner, { ...f.input, messageId: randomUUID(), parts: [{ type: "text", text: "聊别的" }] });
  const active = (await store.claimRun(next.runId, "another-turn", 60_000))!;
  expect(active).not.toBeNull();
  expect(await store.requestCancel(f.owner, f.runId)).toBe("cancelling");
  expect((await store.readRun(active)).status).toBe("running");
});

it("does not report cancelled on a worker crash while the external job can still run", async () => {
  const f = await fixture(); await store.recordExternalTask(f.lease, f.task);
  await store.requestCancel(f.owner, f.runId);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [f.runId]);
  await store.recoverExpiredRuns();
  expect((await store.readSnapshot(f.owner, f.sessionId)).runs[0]!.status).toBe("cancelling");
});
