import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { requirePool } from "../db/pool.js";
import { AgentSubtaskStore, delegationContinuationRef } from "../db/agent-subtask-store.js";
import type { DelegatedTaskSpec } from "../agent/delegation/contracts.js";
import { GeneralAgentStore } from "../db/general-agent-store.js";
import { appendAgentSessionEvents, ensureAgentSession } from "../db/agent-session-store.js";
import { generalTextResult } from "../agent/general/tools.js";
import { PgWorkflowEventStore } from "../workflow/pg-event-store.js";

const spec = (ownerId: string): DelegatedTaskSpec => ({
  taskId: randomUUID(), parent: { kind: "general", sessionId: randomUUID(), runId: randomUUID(), stepKey: "compare" },
  purpose: "research", instruction: "比较两份原文", systemPrompt: "按原文证据回答，不改稿。",
  context: { id: randomUUID(), ownerId, audience: { kind: "author" }, constraints: ["不改稿"], evidence: [], allowedToolNames: ["read_evidence"] },
  inputDigest: "a".repeat(64), modelBindingId: "chosen-service/model-v1", outputContract: "research-v1", budgetRef: "parent-budget",
});

async function deliveredGeneral(childOwner?: string, providerCallId = "delegate-call") {
  const pool = requirePool(); const parentStore = new GeneralAgentStore(pool); const store = new AgentSubtaskStore(pool);
  const owner = randomUUID(); const { sessionId } = await parentStore.createSession(owner, randomUUID());
  const { runId } = await parentStore.submitMessage(owner, { sessionId, messageId: randomUUID(), parts: [{ type: "text", text: "核对资料" }],
    model: { service: "chosen", model: "model" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  const lease = (await parentStore.claimRun(runId, "parent-worker", 60_000))!;
  await parentStore.consumeInputs(lease);
  const stepKey = GeneralAgentStore.toolStepKey(providerCallId);
  const input = spec(childOwner ?? owner); input.parent = { kind: "general", sessionId, runId, stepKey };
  await store.create(input.context.ownerId, input); const child = (await store.claim(input.context.ownerId, input.taskId, "child-worker"))!;
  await store.complete(child, { status: "completed", finishReason: "stop", value: "已核对原文", usage: [] });
  const call = await parentStore.prepareTool(lease, { stepKey, tool: "delegate_task", input: { objective: "核对" }, sideEffect: true, replaySafe: false });
  await parentStore.startTool(lease, call.id);
  await parentStore.recordExternalTask(lease, { stepKey, kind: "agent_subtask", externalId: input.taskId, resourceId: input.taskId, metadata: { inputDigest: input.inputDigest } });
  const waiting = generalTextResult({ status: "waiting_external", taskId: input.taskId });
  await parentStore.finishTool(lease, call.id, { status: "succeeded", receipt: waiting });
  await parentStore.saveRunCheckpoint(lease, { messages: [{ role: "toolResult", toolCallId: providerCallId, toolName: "delegate_task", ...waiting, isError: false, timestamp: 1 }] });
  await parentStore.pauseRun(lease, "waiting_external", "核对中");
  const run = (await parentStore.readSnapshot(owner, sessionId)).runs[0]!;
  const receipt = generalTextResult({ status: "completed", taskId: input.taskId, value: "已核对原文", usage: [] });
  await parentStore.reconcileExternalTask(owner, runId, run.revision, stepKey, { state: "succeeded", summary: "已完成", receipt });
  return { pool, store, input, owner, sessionId, runId, stepKey, callId: call.id };
}

async function deliveredBook(overrides: { owner?: string; sessionOwner?: string; requestId?: string; toolCallId?: string; inputDigest?: string; status?: string } = {}) {
  const pool = requirePool(); const store = new AgentSubtaskStore(pool); const owner = overrides.owner ?? randomUUID();
  const input = spec(owner); const sessionId = randomUUID(); const requestId = randomUUID();
  input.parent = { kind: "book-chat", sessionId, messageId: requestId, stepKey: "book-call" };
  await store.create(owner, input); const child = (await store.claim(owner, input.taskId, "child-worker"))!;
  await store.complete(child, { status: "completed", finishReason: "stop", value: "已核对书稿", usage: [] });
  await ensureAgentSession({ id: sessionId, ownerUserId: overrides.sessionOwner ?? owner, sessionKind: "book" });
  await appendAgentSessionEvents(sessionId, [{ type: "message", version: 1, sessionId, requestId: overrides.requestId ?? requestId,
    uuid: randomUUID(), parentUuid: null, seq: 1, role: "toolResult", timestamp: 1, piTurnIndex: 1, toolCallId: overrides.toolCallId ?? "book-call",
    message: { role: "toolResult", toolCallId: overrides.toolCallId ?? "book-call", toolName: "delegate_task", isError: false, timestamp: 1,
      ...generalTextResult({ taskId: input.taskId, inputDigest: overrides.inputDigest ?? input.inputDigest, status: overrides.status ?? "completed", value: "已核对书稿" }) } }]);
  return { pool, store, owner, input, sessionId, requestId };
}

describe("repairing the committed parent receipt / acknowledgement gap", () => {
  it.each(["matching", "old-epoch", "wrong-ref"])("repairs only the newly authorized Book continuation receipt: %s", async mode => {
    const f = await deliveredBook();
    const parent = { kind: "book-chat" as const, sessionId: f.sessionId, messageId: "new-message", stepKey: "new-call" };
    const ref = delegationContinuationRef(f.input.taskId, parent);
    await f.pool.query("UPDATE agent_subtasks SET lease_epoch=2 WHERE slug=$1", [f.input.taskId]);
    await f.pool.query(`INSERT INTO agent_subtask_events(task_id,attempt,sequence,event_key,kind,payload)
      VALUES($1,1,2,'resume:2','resume',$2)`, [f.input.taskId, { continuationParent: parent, continuationRef: ref, executionEpoch: 2 }]);
    await f.store.reconcileConsumption();
    expect((await f.store.read(f.owner, f.input.taskId)).deliveryStage).toBe("validated");
    await appendAgentSessionEvents(f.sessionId, [{ type: "message", version: 1, sessionId: f.sessionId, requestId: parent.messageId,
      uuid: randomUUID(), parentUuid: null, seq: 2, role: "toolResult", timestamp: 2, piTurnIndex: 2, toolCallId: parent.stepKey,
      message: { role: "toolResult", toolCallId: parent.stepKey, toolName: "delegate_task", isError: false, timestamp: 2,
        ...generalTextResult({ taskId: f.input.taskId, inputDigest: f.input.inputDigest, status: "completed",
          executionEpoch: mode === "old-epoch" ? 1 : 2, continuationRef: mode === "wrong-ref" ? "foreign" : ref }) } }]);
    const restarted = new AgentSubtaskStore(f.pool);
    await restarted.reconcileConsumption(); await restarted.reconcileConsumption();
    expect((await restarted.read(f.owner, f.input.taskId)).deliveryStage).toBe(mode === "matching" ? "consumed" : "validated");
    if (mode === "matching") expect((await restarted.read(f.owner, f.input.taskId)).consumerRef).toBe(`book-chat:${f.sessionId}:new-message:new-call`);
  });

  it.each([false, true])("repairs General consumption from its original checkpoint and tool receipt after restart (signed call=%s)", async signed => {
    const providerCallId = signed ? `gemini_fn:${"signature".repeat(700)}|fc_01234567` : "delegate-call";
    const f = await deliveredGeneral(undefined, providerCallId);
    const { rows } = await f.pool.query("SELECT checkpoint->'messages'->0 AS message FROM agent_run WHERE slug=$1", [f.runId]);
    expect(rows[0].message).toMatchObject({ toolCallId: providerCallId, details: { taskId: f.input.taskId, status: "completed" } });
    expect((await f.store.read(f.owner, f.input.taskId)).deliveryStage).toBe("validated");
    const restored = new AgentSubtaskStore(f.pool);
    await restored.reconcileConsumption();
    expect(await restored.read(f.owner, f.input.taskId)).toMatchObject({ deliveryStage: "consumed", consumerRef: `general:${f.runId}:${f.stepKey}`, attempt: 1 });
    await restored.reconcileConsumption();
    expect((await restored.read(f.owner, f.input.taskId)).consumerRef).toBe(`general:${f.runId}:${f.stepKey}`);
  });

  it("does not consume a child through another owner's General parent", async () => {
    const other = randomUUID(); const f = await deliveredGeneral(other);
    await f.store.reconcileConsumption();
    expect((await f.store.read(other, f.input.taskId)).deliveryStage).toBe("validated");
  });

  it.each(["checkpoint", "receipt", "missing-result", "digest", "parent-cancelled", "cancelled"])("rejects General %s evidence that cannot prove the original completion", async reason => {
    const f = await deliveredGeneral();
    if (reason === "checkpoint") await f.pool.query("UPDATE agent_run SET checkpoint=jsonb_set(checkpoint,'{externalTasks,0,stepKey}','\"different-call\"') WHERE slug=$1", [f.runId]);
    if (reason === "receipt") await f.pool.query("UPDATE agent_tool_call SET receipt=jsonb_set(receipt,'{details,taskId}','\"different-task\"') WHERE slug=$1", [f.callId]);
    if (reason === "missing-result") await f.pool.query("UPDATE agent_run SET checkpoint=jsonb_set(checkpoint,'{messages}','[]') WHERE slug=$1", [f.runId]);
    if (reason === "digest") await f.pool.query("UPDATE agent_run SET checkpoint=jsonb_set(checkpoint,'{externalTasks,0,metadata,inputDigest}','\"different-input\"') WHERE slug=$1", [f.runId]);
    if (reason === "parent-cancelled") await f.pool.query("UPDATE agent_run SET cancel_requested=true,status='cancelled' WHERE slug=$1", [f.runId]);
    if (reason === "cancelled") await f.pool.query("UPDATE agent_subtasks SET status='cancelled',cancel_requested=true WHERE slug=$1", [f.input.taskId]);
    await f.store.reconcileConsumption();
    expect((await f.store.read(f.owner, f.input.taskId)).deliveryStage).toBe("validated");
  });

  it("repairs Book consumption only from the original persisted tool-result event", async () => {
    const f = await deliveredBook(); const restored = new AgentSubtaskStore(f.pool);
    await restored.reconcileConsumption();
    expect(await restored.read(f.owner, f.input.taskId)).toMatchObject({ deliveryStage: "consumed", consumerRef: `book-chat:${f.sessionId}:${f.requestId}:book-call`, attempt: 1 });
    await restored.reconcileConsumption();
    expect((await restored.read(f.owner, f.input.taskId)).deliveryStage).toBe("consumed");
  });

  it.each([
    { sessionOwner: randomUUID() }, { requestId: "different-request" }, { toolCallId: "different-call" },
    { inputDigest: "b".repeat(64) }, { status: "partial" },
  ])("refuses mismatched Book transcript evidence %j", async overrides => {
    const f = await deliveredBook(overrides); await f.store.reconcileConsumption();
    expect((await f.store.read(f.owner, f.input.taskId)).deliveryStage).toBe("validated");
  });

  it("refuses an orphaned Book transcript after the owner deleted the session", async () => {
    const f = await deliveredBook(); await f.pool.query("DELETE FROM agent_session WHERE slug=$1", [f.sessionId]);
    await f.store.reconcileConsumption();
    expect((await f.store.read(f.owner, f.input.taskId)).deliveryStage).toBe("validated");
  });
});

async function deliveredCreation(status: "completed" | "awaiting_review" | "confirmed" = "completed") {
  const pool = requirePool(); const store = new AgentSubtaskStore(pool); const owner = randomUUID();
  const workflowId = randomUUID(); const bookId = randomUUID(); const stepId = "chapter_write-1";
  const parentExecution = { workflowId, stepId, attempt: 2 };
  const sourceDigest = "c".repeat(64); const input = spec(owner);
  input.parent = { kind: "creation", ...parentExecution };
  input.context.bookId = bookId;
  input.context.evidence = [{ ref: "review-snapshot", revision: sourceDigest, digest: sourceDigest, required: true }];
  await store.create(owner, input); const child = (await store.claim(owner, input.taskId, "creation-review"))!;
  await store.complete(child, { status: "completed", finishReason: "stop", value: "原章审稿证据", usage: [] });
  const workflows = new PgWorkflowEventStore({ pool });
  await workflows.append(workflowId, 0, [
    { type: "workflow.created", data: { plan: { id: workflowId, mode: "write", steps: [{ id: stepId, type: "chapter_write", version: 1, input: { bookId }, requiresReview: true }] } } },
    { type: "step.started", data: { stepId, attempt: 2, fingerprint: "chapter-input" } },
    { type: "step.output-written", data: { stepId, artifacts: [], usage: { tokens: 10, costUsd: 0 }, output: {
      content: "原章正文保留", reviewEvidenceRefs: [{ taskId: input.taskId, inputDigest: input.inputDigest, sourceDigest, parentExecution }],
    } } },
    ...(status === "completed" ? [] : [{ type: status === "confirmed" ? "step.confirmed" as const : "step.awaiting-review" as const, data: { stepId } }]),
  ]);
  await pool.query("UPDATE workflow_streams SET owner_user_id=$2 WHERE workflow_id=$1", [workflowId, owner]);
  const before = {
    stream: (await pool.query("SELECT mode,status,current_step_id,version FROM workflow_streams WHERE workflow_id=$1", [workflowId])).rows[0],
    step: (await pool.query("SELECT step_id,type,status,attempt,output_json FROM workflow_steps WHERE workflow_id=$1 AND step_id=$2", [workflowId, stepId])).rows[0],
  };
  return { pool, store, owner, input, workflowId, stepId, before };
}

describe("creation consumption from the original chapter output", () => {
  it("does not consume evidence from an uncommitted parent output", async () => {
    const f = await deliveredCreation();
    await f.pool.query("UPDATE workflow_steps SET output_json=NULL WHERE workflow_id=$1 AND step_id=$2", [f.workflowId, f.stepId]);
    const writer = await f.pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("UPDATE workflow_steps SET output_json=$3::jsonb WHERE workflow_id=$1 AND step_id=$2", [f.workflowId, f.stepId, JSON.stringify(f.before.step.output_json)]);
      await f.store.reconcileConsumption();
      expect((await f.store.read(f.owner, f.input.taskId)).deliveryStage).toBe("validated");
      await writer.query("COMMIT");
      await f.store.reconcileConsumption();
      expect((await f.store.read(f.owner, f.input.taskId)).deliveryStage).toBe("consumed");
    } finally { await writer.query("ROLLBACK"); writer.release(); }
  });

  it.each(["completed", "awaiting_review", "confirmed"] as const)("repairs %s chapter evidence after restart without advancing the workflow", async status => {
    const f = await deliveredCreation(status); const restored = new AgentSubtaskStore(f.pool);
    await restored.reconcileConsumption(); await restored.reconcileConsumption();
    expect(await restored.read(f.owner, f.input.taskId)).toMatchObject({ status: "completed", deliveryStage: "consumed", attempt: 1,
      consumerRef: `creation:${f.workflowId}:${f.stepId}:2` });
    expect({
      stream: (await f.pool.query("SELECT mode,status,current_step_id,version FROM workflow_streams WHERE workflow_id=$1", [f.workflowId])).rows[0],
      step: (await f.pool.query("SELECT step_id,type,status,attempt,output_json FROM workflow_steps WHERE workflow_id=$1 AND step_id=$2", [f.workflowId, f.stepId])).rows[0],
    }).toEqual(f.before);
  });

  it.each(["owner", "book", "mode", "step", "attempt", "digest", "input", "task", "parentExecution", "cancelled", "workflow-cancelled", "no-output", "uncommitted-step"])("refuses creation evidence with mismatched %s", async reason => {
    const f = await deliveredCreation();
    const changeOutput = (path: string[], value: unknown) => f.pool.query(
      "UPDATE workflow_steps SET output_json=jsonb_set(output_json,$3::text[],$4::jsonb) WHERE workflow_id=$1 AND step_id=$2",
      [f.workflowId, f.stepId, path, JSON.stringify(value)],
    );
    if (reason === "owner") await f.pool.query("UPDATE workflow_streams SET owner_user_id=$2 WHERE workflow_id=$1", [f.workflowId, randomUUID()]);
    if (reason === "book") await f.pool.query("UPDATE workflow_streams SET book_id=$2 WHERE workflow_id=$1", [f.workflowId, randomUUID()]);
    if (reason === "mode") await f.pool.query("UPDATE workflow_streams SET mode='script' WHERE workflow_id=$1", [f.workflowId]);
    if (reason === "step") await f.pool.query("UPDATE workflow_steps SET step_id='other-step' WHERE workflow_id=$1 AND step_id=$2", [f.workflowId, f.stepId]);
    if (reason === "attempt") await f.pool.query("UPDATE workflow_steps SET attempt=3 WHERE workflow_id=$1 AND step_id=$2", [f.workflowId, f.stepId]);
    if (reason === "digest") await changeOutput(["reviewEvidenceRefs", "0", "sourceDigest"], "d".repeat(64));
    if (reason === "input") await changeOutput(["reviewEvidenceRefs", "0", "inputDigest"], "d".repeat(64));
    if (reason === "task") await changeOutput(["reviewEvidenceRefs", "0", "taskId"], randomUUID());
    if (reason === "parentExecution") await changeOutput(["reviewEvidenceRefs", "0", "parentExecution", "attempt"], 3);
    if (reason === "cancelled") await f.pool.query("UPDATE agent_subtasks SET cancel_requested=true WHERE slug=$1", [f.input.taskId]);
    if (reason === "workflow-cancelled") await f.pool.query("UPDATE workflow_streams SET status='cancelled' WHERE workflow_id=$1", [f.workflowId]);
    if (reason === "no-output") await f.pool.query("UPDATE workflow_steps SET output_json=NULL WHERE workflow_id=$1 AND step_id=$2", [f.workflowId, f.stepId]);
    if (reason === "uncommitted-step") await f.pool.query("UPDATE workflow_steps SET status='running' WHERE workflow_id=$1 AND step_id=$2", [f.workflowId, f.stepId]);
    await f.store.reconcileConsumption();
    expect((await f.store.read(f.owner, f.input.taskId)).deliveryStage).toBe("validated");
  });
});

describe("durable Skoob child tasks", () => {
  it("keeps owner boundaries and rejects changed input for the same task", async () => {
    const store = new AgentSubtaskStore(requirePool()); const owner = randomUUID(); const input = spec(owner);
    await store.create(owner, input);
    expect((await store.create(owner, input)).status).toBe("queued");
    await expect(store.create(owner, { ...input, instruction: "改写原文" })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    await expect(store.read(randomUUID(), input.taskId)).rejects.toThrow("NOT_FOUND");
  });

  it("grants only one lease and preserves received output across a fresh store", async () => {
    const pool = requirePool(); const store = new AgentSubtaskStore(pool); const owner = randomUUID(); const input = spec(owner);
    await store.create(owner, input);
    const claims = await Promise.all([store.claim(owner, input.taskId, "worker-a"), store.claim(owner, input.taskId, "worker-b")]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const lease = claims.find(Boolean)!;
    await store.complete(lease, { status: "completed", finishReason: "stop", value: { summary: "原文差异" }, usage: [] });
    const restored = await new AgentSubtaskStore(pool).read(owner, input.taskId);
    expect(restored.status).toBe("completed");
    expect(restored.result?.value).toEqual({ summary: "原文差异" });
    expect(await store.claim(owner, input.taskId, "worker-c")).toBeNull();
  });

  it("fences late success after cancellation and never automatically reruns an expired task", async () => {
    const pool = requirePool(); const store = new AgentSubtaskStore(pool); const owner = randomUUID(); const input = spec(owner);
    await store.create(owner, input); const lease = (await store.claim(owner, input.taskId, "worker"))!;
    await store.cancel(owner, input.taskId, "用户取消");
    await expect(store.complete(lease, { status: "completed", finishReason: "stop", value: "late", usage: [] })).rejects.toThrow("SUBTASK_INACTIVE");
    const other = spec(owner); await store.create(owner, other); await store.claim(owner, other.taskId, "lost-worker");
    await pool.query("UPDATE agent_subtasks SET lease_expires_at=now()-interval '1 second' WHERE slug=$1", [other.taskId]);
    await store.reconcileExpired();
    expect((await store.read(owner, other.taskId)).status).toBe("uncertain");
    expect(await store.claim(owner, other.taskId, "new-worker")).toBeNull();
  });

  it("replays a child tool receipt and rejects reusing a call id with different arguments", async () => {
    const store = new AgentSubtaskStore(requirePool()); const owner = randomUUID(); const input = spec(owner);
    await store.create(owner, input); const lease = (await store.claim(owner, input.taskId, "worker"))!;
    expect(await store.prepareTool(lease, "call-1", "read_evidence", { ref: "chapter-1" })).toEqual({ status: "prepared" });
    await expect(store.prepareTool(lease, "call-1", "read_evidence", { ref: "chapter-1" }, true)).rejects.toThrow("TOOL_RESULT_UNCERTAIN");
    await store.prepareTool(lease, "safe-read", "read_evidence", { ref: "chapter-2" }, true);
    expect(await store.prepareTool(lease, "safe-read", "read_evidence", { ref: "chapter-2" }, true)).toEqual({ status: "prepared" });
    const failed = { content: [{ type: "text", text: "原文不可用" }], isError: true };
    await store.finishTool(lease, "safe-read", failed);
    expect(await store.prepareTool(lease, "safe-read", "read_evidence", { ref: "chapter-2" }, true)).toEqual({ status: "completed", result: failed });
    await store.finishTool(lease, "call-1", { content: [{ type: "text", text: "原文" }] });
    expect(await store.prepareTool(lease, "call-1", "read_evidence", { ref: "chapter-1" })).toMatchObject({ status: "completed", result: { content: [{ text: "原文" }] } });
    await expect(store.prepareTool(lease, "call-1", "read_evidence", { ref: "chapter-2" })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
  });
});
