import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { GeneralAgentStore } from "../db/general-agent-store.js";
import { GeneralArtifactService } from "../agent/general/artifacts.js";

let pool: Pool; let store: GeneralAgentStore; let artifacts: GeneralArtifactService; let root: string;
beforeAll(async () => {
  const url = new URL(process.env.SKOOB_DATABASE_URL!); expect(url.searchParams.get("options")).toContain("search_path=");
  pool = new Pool({ connectionString: url.toString() }); store = new GeneralAgentStore(pool);
  root = await mkdtemp(join(tmpdir(), "skoob-external-artifacts-")); artifacts = new GeneralArtifactService(pool, root);
});
afterAll(async () => { await pool?.end(); if (root) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const owner = randomUUID(); const { sessionId } = await store.createSession(owner, randomUUID());
  const { runId } = await store.submitMessage(owner, { messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "统计角色出场" }],
    model: { service: "fixture", model: "raw" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  const lease = (await store.claimRun(runId, "worker", 60_000))!;
  const call = await store.prepareTool(lease, { stepKey: "exec", tool: "workspace_exec", input: {}, sideEffect: true }); await store.startTool(lease, call.id);
  const task = { stepKey: "exec", kind: "workspace_exec", externalId: randomUUID(), resourceId: randomUUID(), metadata: {} };
  await store.recordExternalTask(lease, task); await store.pauseRun(lease, "waiting_external", "正在统计");
  return { owner, sessionId, runId, task, run: (await store.listExternalRuns()).find(run => run.id === runId)! };
}
const file = { kind: "file" as const, title: "角色统计", filename: "counts.json", mimeType: "application/json", bytes: Buffer.from('{"沈星":2}'), sourceRefs: [] };
const receipt = { content: [{ type: "text", text: "统计完成" }], details: { status: "succeeded" } };

it("publishes a verified external file with its receipt atomically and rejects stale publication", async () => {
  const f = await fixture();
  const staged = await artifacts.stageExternal(f.run, f.task.stepKey, "counts", file);
  await expect(artifacts.read(f.owner, f.sessionId, staged.id, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const result = { state: "succeeded" as const, summary: "完成", receipt, artifacts: [staged] };
  expect(await store.reconcileExternalTask(f.owner, f.runId, f.run.revision, f.task.stepKey, result)).toBe(true);
  expect(await store.reconcileExternalTask(f.owner, f.runId, f.run.revision, f.task.stepKey, result)).toBe(false);
  expect(Buffer.from((await artifacts.read(f.owner, f.sessionId, staged.id, 1)).bytes)).toEqual(file.bytes);
  expect((await store.readSnapshot(f.owner, f.sessionId)).artifacts).toHaveLength(1);
  await expect(artifacts.stageExternal(f.run, f.task.stepKey, "late", file)).rejects.toMatchObject({ code: "EXTERNAL_CONTEXT_INACTIVE" });
});
it("allows saved partial output after confirmed cancellation without claiming the task succeeded", async () => {
  const f = await fixture(); await store.requestCancel(f.owner, f.runId);
  const current = (await store.listExternalRuns()).find(run => run.id === f.runId)!;
  const staged = await artifacts.stageExternal(current, f.task.stepKey, "partial", { ...file, metadata: { partial: true } });
  await store.reconcileExternalTask(f.owner, f.runId, current.revision, f.task.stepKey, { state: "cancelled", summary: "已停止，保留输出", receipt, artifacts: [staged] });
  const snapshot = await store.readSnapshot(f.owner, f.sessionId);
  expect(snapshot.runs[0]!.status).toBe("cancelled"); expect(snapshot.artifacts).toHaveLength(1);
});
it("rejects foreign contexts and rolls back a receipt when an artifact's source cannot be validated", async () => {
  const f = await fixture();
  await expect(artifacts.stageExternal({ ...f.run, ownerId: "stranger" }, f.task.stepKey, "bad", file)).rejects.toMatchObject({ code: "EXTERNAL_CONTEXT_INACTIVE" });
  const staged = await artifacts.stageExternal(f.run, f.task.stepKey, "counts", file);
  await expect(store.reconcileExternalTask(f.owner, f.runId, f.run.revision, f.task.stepKey, { state: "succeeded", summary: "bad", receipt,
    artifacts: [{ ...staged, sourceRefs: [{ kind: "attachment", id: "foreign", revision: 1 }] }] })).rejects.toBeDefined();
  expect((await store.readSnapshot(f.owner, f.sessionId)).artifacts).toHaveLength(0);
  expect((await store.listExternalRuns()).find(run => run.id === f.runId)!.revision).toBe(f.run.revision);
});

it("preserves empty files but never publishes files from an execution still running", async () => {
  const f = await fixture();
  const staged = await artifacts.stageExternal(f.run, f.task.stepKey, "empty", { ...file, bytes: Buffer.alloc(0) });
  await expect(store.reconcileExternalTask(f.owner, f.runId, f.run.revision, f.task.stepKey, { state: "running", summary: "运行中", artifacts: [staged] })).rejects.toMatchObject({ code: "INVALID_OUTCOME" });
  expect(await store.reconcileExternalTask(f.owner, f.runId, f.run.revision, f.task.stepKey, { state: "succeeded", summary: "已完成", receipt, artifacts: [staged] })).toBe(true);
  expect((await artifacts.read(f.owner, f.sessionId, staged.id, 1)).bytes).toHaveLength(0);
});
