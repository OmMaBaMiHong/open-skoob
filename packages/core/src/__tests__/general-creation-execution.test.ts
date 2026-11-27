import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { GeneralAgentStore } from "../db/general-agent-store.js";
import { claimGeneralCreationExecution } from "../db/general-creation-execution.js";

let pool: Pool; let store: GeneralAgentStore;
beforeAll(() => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  pool = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL }); store = new GeneralAgentStore(pool);
});
afterAll(async () => { await pool?.end(); });

it("allows only one initializer or stopper for the same workflow, and releases it for recovery", async () => {
  const id = `creation-${randomUUID()}`;
  const first = await claimGeneralCreationExecution(id); expect(first).not.toBeNull();
  try { expect(await claimGeneralCreationExecution(id)).toBeNull(); }
  finally { await first!.release(); }
  const restarted = await claimGeneralCreationExecution(id); expect(restarted).not.toBeNull();
  await restarted!.release(); await restarted!.release();
});

it("accepts only the owner's recorded active external task and rejects dispatch after cancellation", async () => {
  const ownerId = randomUUID(); const { sessionId } = await store.createSession(ownerId, randomUUID());
  const { runId } = await store.submitMessage(ownerId, { sessionId, messageId: randomUUID(), parts: [{ type: "text", text: "创建小说" }],
    model: { service: "fixture", model: "chosen:free" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  const lease = (await store.claimRun(runId, "initializer", 60_000))!;
  const call = await store.prepareTool(lease, { stepKey: "create", tool: "start_novel_creation", input: {}, sideEffect: true });
  await store.startTool(lease, call.id);
  const externalId = `creation-${randomUUID()}`;
  await store.recordExternalTask(lease, { stepKey: "create", kind: "novel_creation", externalId, resourceId: "owned-book", metadata: {} });
  await expect(store.assertExternalDispatchActive(ownerId, runId, externalId)).resolves.toBeUndefined();
  await expect(store.assertExternalDispatchActive("stranger", runId, externalId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(store.assertExternalDispatchActive(ownerId, runId, "invented-workflow")).rejects.toMatchObject({ code: "NOT_FOUND" });
  const execution = (await claimGeneralCreationExecution(externalId))!;
  try {
    await store.requestCancel(ownerId, runId);
    // Cancellation is persisted while the initializer still owns its process lock.
    await expect(store.assertExternalDispatchActive(ownerId, runId, externalId)).rejects.toMatchObject({ code: "RUN_CANCELLED" });
    expect(await claimGeneralCreationExecution(externalId)).toBeNull();
  } finally { await execution.release(); }
  const restarted = (await claimGeneralCreationExecution(externalId))!;
  try { await expect(store.assertExternalDispatchActive(ownerId, runId, externalId)).rejects.toMatchObject({ code: "RUN_CANCELLED" }); }
  finally { await restarted.release(); }
});
