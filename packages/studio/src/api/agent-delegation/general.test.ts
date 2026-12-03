import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Type } from "@earendil-works/pi-ai";
import { generalTextResult, type AgentMessageInput, type GeneralCapability, type SkoobNativeTaskReceipt } from "@skoob/core";
import { AgentSubtaskStore, GeneralAgentStore, delegationContinuationRef, requirePool, subtaskDigest, type GeneralExternalTask } from "@skoob/core/db";
import { DelegationService, type DelegatedTaskHost } from "./service.js";
import type { NativeTaskInvocation } from "./task-executor.js";

const roots: string[] = [];
const services: DelegationService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.stop()));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
const usage = { input: 12, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 15 };
const completed: SkoobNativeTaskReceipt = { status: "completed", output: "原文中的灯是蓝色", result: "原文中的灯是蓝色。来源：attachment:reference:1。未确认事项：无。", usage, finishReason: "stop", nativeSessionRef: "/private/native/session.jsonl" };
async function helper() {
  const module = await import("./general.js").catch(() => ({}));
  expect(module).toHaveProperty("createGeneralDelegationCapability");
  return module as typeof import("./general.js");
}
async function fixture(execute: (invocation: NativeTaskInvocation) => Promise<SkoobNativeTaskReceipt> = async () => completed, assertOwnerActive?: () => Promise<void>,
  parts: AgentMessageInput["parts"] = [{ type: "text", text: "写书前核对参考资料" }]) {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  const root = await mkdtemp(join(tmpdir(), "skoob-general-delegation-")); roots.push(root);
  const store = new GeneralAgentStore(requirePool());
  const ownerId = randomUUID(); const { sessionId } = await store.createSession(ownerId, randomUUID());
  const input: AgentMessageInput = { sessionId, messageId: randomUUID(), parts,
    model: { service: "chosen", model: "chosen-model" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast", creationMode: "conversation" };
  const { runId } = await store.submitMessage(ownerId, input); const lease = (await store.claimRun(runId, "delegation-fixture", 60_000))!;
  await store.consumeInputs(lease);
  const read = vi.fn(async () => generalTextResult({ text: "蓝色灯", ref: "attachment:reference:1" }));
  const capabilities: GeneralCapability[] = [
    ...["web_search", "fetch_url", "list_attachments", "list_skills"].map(name => ({ available: true, effect: "read" as const,
      tool: { name, label: name, description: name, parameters: Type.Object({}, { additionalProperties: false }), execute: read } })),
    { available: true, effect: "read", resources: async raw => [{ id: (raw as { attachmentId: string }).attachmentId, accessible: true }], tool: {
      name: "read_attachment", label: "read_attachment", description: "read original", parameters: Type.Object({ attachmentId: Type.String(), revision: Type.Integer() }, { additionalProperties: false }), execute: read } },
  ];
  const delegated = new DelegationService(new AgentSubtaskStore(requirePool()), root, execute); services.push(delegated);
  const selected = { service: "chosen", apiKey: "must-not-persist", model: { id: "chosen-model", api: "openai-completions" as const,
    baseUrl: "https://model.invalid/v1", contextWindow: 32000, maxTokens: 2000 } };
  const { createGeneralDelegationCapability } = await helper();
  const capability = createGeneralDelegationCapability({ lease, input, store, service: delegated, capabilities, selected,
    context: "已选择第一章与用户写作要求", resourceRefs: [{ id: "reference", revision: 1 }], assertOwnerActive });
  return { store, ownerId, input, lease, delegated, capability, capabilities, selected, context: "已选择第一章与用户写作要求",
    resourceRefs: [{ id: "reference", revision: 1 }], read };
}
async function dispatch(f: Awaited<ReturnType<typeof fixture>>, callId = "original-parent-call") {
  const call = await f.store.prepareTool(f.lease, { stepKey: callId, tool: "delegate_task", input: { objective: "核对灯的颜色" }, sideEffect: true, replaySafe: false });
  await f.store.startTool(f.lease, call.id);
  const receipt = await f.capability.tool.execute(callId, { objective: "核对灯的颜色" }, new AbortController().signal);
  await f.store.finishTool(f.lease, call.id, { status: "succeeded", receipt });
  const task = ((await f.store.readRun(f.lease)).checkpoint.externalTasks as GeneralExternalTask[]).find(task => task.stepKey === callId)!;
  return { callId, call, receipt, task };
}
async function pause(f: Awaited<ReturnType<typeof fixture>>, saved: Awaited<ReturnType<typeof dispatch>>) {
  await f.store.saveRunCheckpoint(f.lease, { messages: [{ role: "toolResult", toolCallId: saved.callId, toolName: "delegate_task", ...saved.receipt, isError: false, timestamp: 1 }] });
  await f.store.pauseRun(f.lease, "waiting_external", "资料核对中");
  return (await f.store.readSnapshot(f.ownerId, f.input.sessionId)).runs[0]!;
}
async function giveTaskTestCheckpoint(f: Awaited<ReturnType<typeof fixture>>, taskId: string) {
  await vi.waitFor(async () => expect((await f.delegated.result(f.ownerId, taskId)).status).toBe("completed"));
  const task = await f.delegated.result(f.ownerId, taskId);
  await f.delegated.store.pool.query(`UPDATE agent_subtasks SET status='partial',result=jsonb_set(jsonb_set(result,'{status}','"partial"'::jsonb),
    '{nativeSessionRef}',to_jsonb($2::text),true) WHERE slug=$1`, [task.id, "session-pg:general-test-checkpoint"]);
}
async function nextParent(f: Awaited<ReturnType<typeof fixture>>, sameSession = true,
  assertCapabilityRefsActive?: (refs: AgentMessageInput["capabilityRefs"]) => Promise<string>) {
  const sessionId = sameSession ? f.input.sessionId : (await f.store.createSession(f.ownerId, randomUUID())).sessionId;
  const input: AgentMessageInput = { ...f.input, sessionId, messageId: randomUUID(), parts: [{ type: "text", text: "请继续前一轮尚未完成的资料核对" }] };
  const { runId } = await f.store.submitMessage(f.ownerId, input);
  const lease = (await f.store.claimRun(runId, "continuation-fixture", 60_000))!;
  await f.store.consumeInputs(lease);
  const { createGeneralDelegationCapability } = await helper();
  const capability = createGeneralDelegationCapability({ lease, input, store: f.store, service: f.delegated,
    capabilities: f.capabilities, selected: f.selected, context: "这是当前轮上下文，续跑必须保留原上下文",
    resourceRefs: f.resourceRefs, assertCapabilityRefsActive });
  return { input, lease, capability };
}

it("links the original parent ledger before native execution and limits selected read sources in creation mode", async () => {
  let f!: Awaited<ReturnType<typeof fixture>>;
  const execute = vi.fn(async (invocation: NativeTaskInvocation) => {
    const run = await f.store.readRun(f.lease);
    expect(run.checkpoint.externalTasks).toEqual([expect.objectContaining({ kind: "agent_subtask", stepKey: "original-parent-call", externalId: invocation.request.taskId })]);
    await invocation.assertActive();
    expect(invocation.request.tools.map(tool => tool.name).sort()).toEqual(["skoob_fetch_url", "skoob_read_attachment", "skoob_web_search"]);
    await expect(invocation.invoke("bad-version", "skoob_read_attachment", { attachmentId: "reference", revision: 2 }, invocation.signal)).rejects.toThrow("SUBTASK_RESOURCE_REVISION_MISMATCH");
    await expect(invocation.invoke("other-source", "skoob_read_attachment", { attachmentId: "other", revision: 1 }, invocation.signal)).rejects.toThrow();
    await invocation.invoke("good", "skoob_read_attachment", { attachmentId: "reference", revision: 1 }, invocation.signal);
    return completed;
  });
  f = await fixture(execute);
  expect(f.capability).toMatchObject({ available: true, effect: "private_write", replaySafe: false });
  const saved = await dispatch(f);
  await vi.waitFor(async () => expect((await f.delegated.result(f.ownerId, saved.task.externalId)).status).toBe("completed"));
  expect(f.read).toHaveBeenCalledTimes(1);
  expect(saved.receipt.details).toMatchObject({ status: "waiting_external", taskId: saved.task.externalId });
  expect(JSON.stringify(saved.task.metadata)).not.toContain("must-not-persist");
});

it("resolves a resume target only through the owner's same-session General history and returns its original input", async () => {
  const f = await fixture(); const saved = await dispatch(f);
  const history = await f.store.readSessionExternalTasks(f.ownerId, f.input.sessionId, saved.task.externalId);
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ run: { id: f.lease.id, sessionId: f.input.sessionId }, task: saved.task,
    input: { messageId: f.input.messageId, sessionId: f.input.sessionId, capabilityRefs: [] } });
  const otherSession = (await f.store.createSession(f.ownerId, randomUUID())).sessionId;
  expect(await f.store.readSessionExternalTasks(f.ownerId, otherSession, saved.task.externalId)).toEqual([]);
  expect(await f.store.readSessionExternalTasks(randomUUID(), f.input.sessionId, saved.task.externalId)).toEqual([]);
});

it("explicitly resumes the same task in a new run, links the continuation receipt to the new parent, and deduplicates a repeated command", async () => {
  const execute = vi.fn(async () => completed);
  const f = await fixture(execute);
  const originalCapabilityRefs: AgentMessageInput["capabilityRefs"] = [{ kind: "source", id: "selected-source" }];
  f.input.capabilityRefs = originalCapabilityRefs;
  const assertCapabilityRefsActive = vi.fn(async () => "原始选定资料正文");
  const { createGeneralDelegationCapability } = await helper();
  f.capability = createGeneralDelegationCapability({ lease: f.lease, input: f.input, store: f.store, service: f.delegated,
    capabilities: f.capabilities, selected: f.selected, context: `${f.context}\n\n用户选定的资料引用：\n原始选定资料正文`,
    resourceRefs: f.resourceRefs, assertCapabilityRefsActive });
  const original = await dispatch(f); const oldRun = await pause(f, original);
  expect(original.task.metadata.capabilityRefs).toEqual(originalCapabilityRefs);
  expect((await f.store.readSessionExternalTasks(f.ownerId, f.input.sessionId, original.task.externalId))[0]!.input.capabilityRefs).toEqual([]);
  await vi.waitFor(async () => expect((await f.delegated.result(f.ownerId, original.task.externalId)).status).toBe("completed"));
  const originalTask = await f.delegated.result(f.ownerId, original.task.externalId);
  const fakeCheckpoint = "session-pg:general-continuation-fixture";
  await f.delegated.store.pool.query(`UPDATE agent_subtasks SET status='partial',result=jsonb_set(jsonb_set(result,'{status}','"partial"'::jsonb),
    '{nativeSessionRef}',to_jsonb($2::text),true) WHERE slug=$1`, [originalTask.id, fakeCheckpoint]);
  const task = await f.delegated.result(f.ownerId, originalTask.id);
  const originalSpecDigest = subtaskDigest(task.spec);
  const next = await nextParent(f, true, assertCapabilityRefsActive);
  const callId = "new-parent-resume-call";
  const parent = { kind: "general" as const, sessionId: next.lease.sessionId, runId: next.lease.id, stepKey: callId };
  const continuationRef = delegationContinuationRef(task.id, parent);
  const currentEpoch = task.epoch + 1;
  const readContinuation = vi.spyOn(f.delegated.store, "readContinuation").mockImplementation(async (_ownerId, taskId, ref) =>
    taskId === task.id && ref === continuationRef ? { parent, epoch: currentEpoch } : null);
  const consumed = vi.spyOn(f.delegated.store, "consumedContinuation").mockResolvedValue(undefined);
  let capturedHost!: DelegatedTaskHost;
  let claimedEpoch: number | undefined;
  const originalBind = f.delegated.bind.bind(f.delegated);
  vi.spyOn(f.delegated, "bind").mockImplementation(host => {
    capturedHost = host;
    const port = originalBind(host);
    return { ...port, startResume: async (spec, checkpointRef) => {
      expect(subtaskDigest(spec)).toBe(originalSpecDigest);
      expect(checkpointRef).toBe(fakeCheckpoint);
      expect(host.context).toBe(task.contextPacket?.protectedInput.content);
      await host.beforeStart?.(await f.delegated.result(f.ownerId, task.id));
      if (claimedEpoch === undefined) {
        claimedEpoch = currentEpoch;
        await f.delegated.store.pool.query(`UPDATE agent_subtasks SET status='completed',lease_epoch=$2,
          result=jsonb_set(result,'{status}','"completed"'::jsonb) WHERE slug=$1`, [task.id, currentEpoch]);
      }
      return { taskId: task.id, executionEpoch: claimedEpoch, continuationRef };
    } };
  });

  const toolInput = { resumeTaskId: task.id };
  const call = await f.store.prepareTool(next.lease, { stepKey: callId, tool: "delegate_task", input: toolInput, sideEffect: true, replaySafe: false });
  await f.store.startTool(next.lease, call.id);
  const receipt = await next.capability.tool.execute(callId, toolInput, new AbortController().signal);
  expect(assertCapabilityRefsActive).toHaveBeenCalledWith(originalCapabilityRefs);
  await f.store.finishTool(next.lease, call.id, { status: "succeeded", receipt });
  const linked = ((await f.store.readRun(next.lease)).checkpoint.externalTasks as GeneralExternalTask[]).find(item => item.stepKey === callId)!;
  expect(linked).toMatchObject({ externalId: task.id, resourceId: task.id,
    metadata: { inputDigest: task.spec.inputDigest, modelBindingId: task.spec.modelBindingId, continuationRef,
      originParent: task.spec.parent, originLink: { runId: oldRun.id, stepKey: original.task.stepKey, callId: original.task.callId } } });
  await next.capability.tool.execute(callId, toolInput, new AbortController().signal);
  expect(claimedEpoch).toBe(currentEpoch);
  expect(subtaskDigest((await f.delegated.result(f.ownerId, task.id)).spec)).toBe(originalSpecDigest);
  expect(execute).toHaveBeenCalledTimes(1);

  await f.store.saveRunCheckpoint(next.lease, { messages: [{ role: "toolResult", toolCallId: callId, toolName: "delegate_task", ...receipt, isError: false, timestamp: 2 }] });
  await f.store.pauseRun(next.lease, "waiting_external", "资料核对续跑中");
  const currentRun = (await f.store.readSnapshot(f.ownerId, next.input.sessionId)).runs.find(run => run.id === next.lease.id)!;
  const { observeDelegatedTask, acknowledgeDelegatedTask } = await helper();
  const observation = (await observeDelegatedTask(currentRun, linked, f.delegated))!;
  expect(observation).toMatchObject({ state: "succeeded", receipt: { details: { executionEpoch: currentEpoch, continuationRef } } });
  await expect(observeDelegatedTask({ ...currentRun, id: randomUUID() }, linked, f.delegated)).rejects.toThrow("SUBTASK_CONTINUATION_PARENT_MISMATCH");
  expect(readContinuation).toHaveBeenCalled();
  expect(await f.store.reconcileExternalTask(currentRun.ownerId, currentRun.id, currentRun.revision, callId, observation)).toBe(true);
  await acknowledgeDelegatedTask(currentRun, linked, observation, f.delegated);
  expect(consumed).toHaveBeenCalledWith(f.ownerId, task.id, task.spec.inputDigest, continuationRef, parent);
  const snapshot = await f.store.readSnapshot(f.ownerId, next.input.sessionId);
  expect(snapshot.runs.find(run => run.id === next.lease.id)?.checkpoint.messages)
    .toEqual([expect.objectContaining({ toolCallId: callId, details: expect.objectContaining({ taskId: task.id, continuationRef }) })]);
  expect(snapshot.runs.find(run => run.id === oldRun.id)?.checkpoint.messages)
    .toEqual([expect.objectContaining({ toolCallId: original.callId, details: expect.objectContaining({ taskId: task.id }) })]);
});

it("restarts from scratch when a new tool step tries to continue from the original user message", async () => {
  const f = await fixture(); const original = await dispatch(f);
  await giveTaskTestCheckpoint(f, original.task.externalId);
  const stepKey = "different-step-same-message";
  await f.store.startTool(f.lease, (await f.store.prepareTool(f.lease,
    { stepKey, tool: "delegate_task", input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false })).id);
  const receipt = await f.capability.tool.execute(stepKey, { resumeTaskId: original.task.externalId }, new AbortController().signal);
  expect(receipt.details).toMatchObject({ status: "waiting_external" });
  const restartedId = (receipt.details as { taskId: string }).taskId;
  expect(restartedId).not.toBe(original.task.externalId);
  expect((await f.delegated.result(f.ownerId, restartedId)).spec.instruction).toBe("核对灯的颜色");
});

it("allows a real later message steered into the same run but rejects its reuse for another continuation epoch", async () => {
  const f = await fixture(); const original = await dispatch(f);
  await giveTaskTestCheckpoint(f, original.task.externalId);
  const laterInput: AgentMessageInput = { ...f.input, messageId: randomUUID(), parts: [{ type: "text", text: "继续核对刚才的资料" }] };
  const submitted = await f.store.submitMessage(f.ownerId, laterInput);
  expect(submitted.runId).toBe(f.lease.id);
  await f.store.saveRunCheckpoint(f.lease, {}, [laterInput.messageId]);
  const currentInput = (await f.store.readRunInputs(f.lease)).find(row => row.input.messageId === laterInput.messageId)!.input;
  const { createGeneralDelegationCapability } = await helper();
  const capability = createGeneralDelegationCapability({ lease: f.lease, input: currentInput, store: f.store,
    service: f.delegated, capabilities: f.capabilities, selected: f.selected, context: "同 run 后续轮上下文",
    resourceRefs: f.resourceRefs });
  const firstStep = "same-run-first-continuation";
  const firstParent = { kind: "general" as const, sessionId: f.lease.sessionId, runId: f.lease.id, stepKey: firstStep };
  const firstRef = delegationContinuationRef(original.task.externalId, firstParent);
  const originalBind = f.delegated.bind.bind(f.delegated); const bind = vi.spyOn(f.delegated, "bind");
  let starts = 0;
  bind.mockImplementation(host => {
    const port = originalBind(host);
    return { ...port, startResume: async spec => {
      starts++;
      const task = await f.delegated.result(f.ownerId, spec.taskId);
      await host.beforeStart?.(task);
      const epoch = task.epoch + 1;
      await f.delegated.store.pool.query("UPDATE agent_subtasks SET lease_epoch=$2 WHERE slug=$1", [task.id, epoch]);
      return { taskId: task.id, executionEpoch: epoch, continuationRef: firstRef };
    } };
  });
  vi.spyOn(f.delegated.store, "listContinuations").mockImplementation(async () => starts === 0 ? []
    : [{ ref: firstRef, parent: firstParent, epoch: 2, attempt: 1 }]);

  const firstToolCall = await f.store.prepareTool(f.lease, { stepKey: firstStep, tool: "delegate_task",
    input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false });
  await f.store.startTool(f.lease, firstToolCall.id);
  const receipt = await capability.tool.execute(firstStep, { resumeTaskId: original.task.externalId }, new AbortController().signal);
  await f.store.finishTool(f.lease, firstToolCall.id, { status: "succeeded", receipt });
  expect(receipt.details).toMatchObject({ status: "waiting_external", taskId: original.task.externalId });
  const firstLink = ((await f.store.readRun(f.lease)).checkpoint.externalTasks as GeneralExternalTask[]).find(link => link.stepKey === firstStep)!;
  expect(firstLink.metadata.sourceMessageId).toBe(laterInput.messageId);
  const replayStep = "same-message-new-continuation";
  await f.store.startTool(f.lease, (await f.store.prepareTool(f.lease,
    { stepKey: replayStep, tool: "delegate_task", input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false })).id);
  const replay = await capability.tool.execute(replayStep, { resumeTaskId: original.task.externalId }, new AbortController().signal);
  expect(replay.details).toMatchObject({ status: "waiting_external" });
  expect((replay.details as { taskId: string }).taskId).not.toBe(original.task.externalId);
  expect(starts).toBe(1); // 降级走全新派发，不碰 startResume
});

it("restarts in-session when a cross-session resume request cannot be linked", async () => {
  const execute = vi.fn(async () => completed);
  const f = await fixture(execute); const original = await dispatch(f);
  await vi.waitFor(async () => expect((await f.delegated.result(f.ownerId, original.task.externalId)).status).toBe("completed"));
  const next = await nextParent(f, false);
  await f.store.startTool(next.lease, (await f.store.prepareTool(next.lease,
    { stepKey: "cross-session-resume", tool: "delegate_task", input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false })).id);
  const receipt = await next.capability.tool.execute("cross-session-resume", { resumeTaskId: original.task.externalId }, new AbortController().signal);
  expect(receipt.details).toMatchObject({ status: "waiting_external" });
  expect((receipt.details as { taskId: string }).taskId).not.toBe(original.task.externalId);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
});

it("does not dispatch a duplicate for an active task that cannot be linked across sessions", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const execute = vi.fn(async () => { await pending; return completed; });
  const f = await fixture(execute);
  try {
    const original = await dispatch(f);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    await pause(f, original);
    const next = await nextParent(f, false);
    const stepKey = "cross-session-active-resume";
    const call = await f.store.prepareTool(next.lease, { stepKey, tool: "delegate_task",
      input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false });
    await f.store.startTool(next.lease, call.id);
    const receipt = await next.capability.tool.execute(stepKey, { resumeTaskId: original.task.externalId }, new AbortController().signal);
    expect(receipt.details).toMatchObject({ status: "succeeded", taskId: original.task.externalId,
      summary: expect.stringContaining("仍在处理中") });
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await f.store.readRun(next.lease)).checkpoint.externalTasks).toBeUndefined();
  } finally { release(); }
});

it("propagates database errors while resolving a failed resume target", async () => {
  const execute = vi.fn(async () => completed);
  const f = await fixture(execute);
  const next = await nextParent(f, false);
  vi.spyOn(f.delegated, "result").mockRejectedValueOnce(new Error("DATABASE_UNAVAILABLE"));
  const missingTaskId = randomUUID();
  const stepKey = "resume-target-database-error";
  const call = await f.store.prepareTool(next.lease, { stepKey, tool: "delegate_task",
    input: { resumeTaskId: missingTaskId }, sideEffect: true, replaySafe: false });
  await f.store.startTool(next.lease, call.id);
  await expect(next.capability.tool.execute(stepKey, { resumeTaskId: missingTaskId }, new AbortController().signal))
    .rejects.toThrow("DATABASE_UNAVAILABLE");
  expect(execute).not.toHaveBeenCalled();
});

it("does not turn a resolved owner mismatch into a successful missing-task result", async () => {
  const execute = vi.fn(async () => completed);
  const f = await fixture(execute); const original = await dispatch(f);
  await vi.waitFor(async () => expect((await f.delegated.result(f.ownerId, original.task.externalId)).status).toBe("completed"));
  const next = await nextParent(f, false);
  const originalTask = await f.delegated.result(f.ownerId, original.task.externalId);
  vi.spyOn(f.delegated, "result").mockResolvedValueOnce({ ...originalTask, ownerId: randomUUID() });
  const stepKey = "resume-target-owner-mismatch";
  const call = await f.store.prepareTool(next.lease, { stepKey, tool: "delegate_task",
    input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false });
  await f.store.startTool(next.lease, call.id);
  await expect(next.capability.tool.execute(stepKey, { resumeTaskId: original.task.externalId }, new AbortController().signal))
    .rejects.toThrow("SUBTASK_PARENT_MISMATCH");
  expect(execute).toHaveBeenCalledTimes(1);
});

it("restarts from scratch when a legacy external link cannot prove its frozen user input", async () => {
  const f = await fixture(); const original = await dispatch(f);
  await pause(f, original);
  await giveTaskTestCheckpoint(f, original.task.externalId);
  await f.store.pool.query(`UPDATE agent_run SET checkpoint=jsonb_set(checkpoint, '{externalTasks,0,metadata}',
    (checkpoint->'externalTasks'->0->'metadata') - 'capabilityRefs') WHERE slug=$1`, [f.lease.id]);
  await f.store.pool.query(`UPDATE agent_input SET payload=jsonb_set(payload, '{parts,0,text}', '"另一个人的问题"'::jsonb) WHERE slug=$1`, [f.lease.inputId]);
  const next = await nextParent(f);
  await f.store.startTool(next.lease, (await f.store.prepareTool(next.lease,
    { stepKey: "legacy-input-mismatch", tool: "delegate_task", input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false })).id);
  const receipt = await next.capability.tool.execute("legacy-input-mismatch", { resumeTaskId: original.task.externalId }, new AbortController().signal);
  expect(receipt.details).toMatchObject({ status: "waiting_external" });
  expect((receipt.details as { taskId: string }).taskId).not.toBe(original.task.externalId);
});

it("restarts from scratch when reference content changed behind an unchanged capability ref ID", async () => {
  const f = await fixture();
  const capabilityRefs: AgentMessageInput["capabilityRefs"] = [{ kind: "source", id: "selected-source" }];
  f.input.capabilityRefs = capabilityRefs;
  const resolve = vi.fn(async () => "原始资料内容");
  const { createGeneralDelegationCapability } = await helper();
  f.capability = createGeneralDelegationCapability({ lease: f.lease, input: f.input, store: f.store, service: f.delegated,
    capabilities: f.capabilities, selected: f.selected, context: `${f.context}\n\n用户选定的资料引用：\n原始资料内容`,
    resourceRefs: f.resourceRefs, assertCapabilityRefsActive: resolve });
  const original = await dispatch(f); await pause(f, original); await giveTaskTestCheckpoint(f, original.task.externalId);
  const next = await nextParent(f, true, async refs => {
    expect(refs).toEqual(capabilityRefs);
    return "同 ID 但已变化的资料内容";
  });
  const bind = vi.spyOn(f.delegated, "bind"); const record = vi.spyOn(f.store, "recordExternalTask");
  await f.store.startTool(next.lease, (await f.store.prepareTool(next.lease,
    { stepKey: "changed-reference-content", tool: "delegate_task", input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false })).id);
  const receipt = await next.capability.tool.execute("changed-reference-content", { resumeTaskId: original.task.externalId }, new AbortController().signal);
  expect(receipt.details).toMatchObject({ status: "waiting_external" });
  expect((receipt.details as { taskId: string }).taskId).not.toBe(original.task.externalId);
  expect(bind).toHaveBeenCalled();
  expect(record).toHaveBeenCalled();
});

it("rebuilds after a historical parent cancellation when the child has already settled", async () => {
  const execute = vi.fn(async () => completed);
  const f = await fixture(execute); const original = await dispatch(f);
  await pause(f, original);
  await giveTaskTestCheckpoint(f, original.task.externalId);
  const next = await nextParent(f);
  await f.store.pool.query("UPDATE agent_run SET status='cancelling',cancel_requested=true WHERE slug=$1", [f.lease.id]);
  const stepKey = "settled-cancelled-origin";
  const call = await f.store.prepareTool(next.lease, { stepKey, tool: "delegate_task",
    input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false });
  await f.store.startTool(next.lease, call.id);
  const receipt = await next.capability.tool.execute(stepKey, { resumeTaskId: original.task.externalId }, new AbortController().signal);
  expect(receipt.details).toMatchObject({ status: "waiting_external" });
  expect((receipt.details as { taskId: string }).taskId).not.toBe(original.task.externalId);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
});

it("observes a running child through the current General parent without dispatching a second task", async () => {
  const { observeDelegatedTask, acknowledgeDelegatedTask } = await helper();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const execute = vi.fn(async () => { await pending; return completed; });
  const f = await fixture(execute);
  try {
    const original = await dispatch(f);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    const originalRun = await pause(f, original);
    const next = await nextParent(f);
    const stepKey = "observe-running-child";
    const call = await f.store.prepareTool(next.lease, { stepKey, tool: "delegate_task",
      input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false });
    await f.store.startTool(next.lease, call.id);
    const receipt = await next.capability.tool.execute(stepKey, { resumeTaskId: original.task.externalId }, new AbortController().signal);
    expect(receipt.details).toMatchObject({ status: "waiting_external", taskId: original.task.externalId,
      summary: "已有资料核对任务仍在处理中，等待结果" });
    await f.store.finishTool(next.lease, call.id, { status: "succeeded", receipt });
    expect(execute).toHaveBeenCalledTimes(1);

    const executingRun = await f.store.readRun(next.lease);
    const external = (executingRun.checkpoint.externalTasks as GeneralExternalTask[]).find(task => task.stepKey === stepKey)!;
    expect(external).toMatchObject({ externalId: original.task.externalId, resourceId: original.task.externalId,
      metadata: { observationOnly: true, originLink: { runId: f.lease.id, stepKey: original.task.stepKey, callId: original.task.callId } } });
    expect(await observeDelegatedTask(executingRun, external, f.delegated)).toMatchObject({ state: "running" });

    const cancel = vi.spyOn(f.delegated, "cancel").mockResolvedValue(undefined);
    expect(await observeDelegatedTask({ ...executingRun, cancelRequested: true }, external, f.delegated))
      .toMatchObject({ state: "cancelled", summary: "已停止本轮进度观察，原资料核对任务继续执行" });
    expect(cancel).not.toHaveBeenCalled();
    expect((await f.delegated.result(f.ownerId, original.task.externalId)).cancelRequested).toBe(false);

    release();
    await vi.waitFor(async () => expect((await f.delegated.result(f.ownerId, original.task.externalId)).status).toBe("completed"));
    const originalObservation = (await observeDelegatedTask(originalRun, original.task, f.delegated))!;
    expect(originalObservation).toMatchObject({ state: "succeeded" });
    expect(await f.store.reconcileExternalTask(originalRun.ownerId, originalRun.id, originalRun.revision,
      original.task.stepKey, originalObservation)).toBe(true);
    await acknowledgeDelegatedTask(originalRun, original.task, originalObservation, f.delegated);
    expect((await f.delegated.result(f.ownerId, original.task.externalId)).deliveryStage).toBe("consumed");

    await f.store.saveRunCheckpoint(next.lease, { messages: [{ role: "toolResult", toolCallId: call.id, toolName: "delegate_task",
      ...receipt, isError: false, timestamp: 2 }] });
    await f.store.pauseRun(next.lease, "waiting_external", "资料核对中");
    const run = (await f.store.readSnapshot(f.ownerId, next.input.sessionId)).runs.find(item => item.id === next.lease.id)!;
    const observation = (await observeDelegatedTask(run, external, f.delegated))!;
    expect(observation).toMatchObject({ state: "succeeded" });
    expect(await f.store.reconcileExternalTask(run.ownerId, run.id, run.revision, stepKey, observation)).toBe(true);
    await acknowledgeDelegatedTask(run, external, observation, f.delegated);
    expect((await f.delegated.result(f.ownerId, original.task.externalId)).deliveryStage).toBe("consumed");
    expect(execute).toHaveBeenCalledTimes(1);
  } finally { release(); }
});

it("waits on an active child cancellation and links it to the new General parent", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const execute = vi.fn(async () => { await pending; return completed; });
  const f = await fixture(execute);
  try {
    const original = await dispatch(f);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    await pause(f, original);
    const next = await nextParent(f);
    await f.store.pool.query("UPDATE agent_run SET status='cancelling',cancel_requested=true WHERE slug=$1", [f.lease.id]);
    const stepKey = "observe-cancelling-child";
    const call = await f.store.prepareTool(next.lease, { stepKey, tool: "delegate_task",
      input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false });
    await f.store.startTool(next.lease, call.id);
    const receipt = await next.capability.tool.execute(stepKey, { resumeTaskId: original.task.externalId }, new AbortController().signal);
    expect(receipt.details).toMatchObject({ status: "waiting_external", taskId: original.task.externalId,
      summary: "已有资料核对任务正在取消，等待取消结果" });
    await f.store.finishTool(next.lease, call.id, { status: "succeeded", receipt });
    expect(execute).toHaveBeenCalledTimes(1);
    const run = await f.store.readRun(next.lease);
    const external = (run.checkpoint.externalTasks as GeneralExternalTask[]).find(task => task.stepKey === stepKey)!;
    expect(external.metadata.observationOnly).toBe(true);
  } finally { release(); }
});

it("observes an already resumed epoch-two task as running without claiming its continuation", async () => {
  const { observeDelegatedTask } = await helper();
  const execute = vi.fn(async () => completed);
  const f = await fixture(execute);
  const original = await dispatch(f);
  await pause(f, original);
  await giveTaskTestCheckpoint(f, original.task.externalId);
  await f.delegated.store.pool.query(`UPDATE agent_subtasks SET status='running',lease_epoch=2,lease_owner='review-active-resume',
    lease_expires_at=clock_timestamp()+interval '1 minute' WHERE slug=$1`, [original.task.externalId]);
  try {
    const next = await nextParent(f);
    const stepKey = "observe-epoch-two-task";
    const call = await f.store.prepareTool(next.lease, { stepKey, tool: "delegate_task",
      input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false });
    await f.store.startTool(next.lease, call.id);
    const receipt = await next.capability.tool.execute(stepKey, { resumeTaskId: original.task.externalId }, new AbortController().signal);
    expect(receipt.details).toMatchObject({ status: "waiting_external", taskId: original.task.externalId });
    expect(execute).toHaveBeenCalledTimes(1);
    await f.store.finishTool(next.lease, call.id, { status: "succeeded", receipt });
    const run = await f.store.readRun(next.lease);
    const external = (run.checkpoint.externalTasks as GeneralExternalTask[]).find(task => task.stepKey === stepKey)!;
    expect(await f.delegated.result(f.ownerId, original.task.externalId)).toMatchObject({ status: "running", epoch: 2 });
    expect(await observeDelegatedTask(run, external, f.delegated)).toMatchObject({ state: "running" });
    expect(execute).toHaveBeenCalledTimes(1);
  } finally {
    await f.delegated.store.pool.query(`UPDATE agent_subtasks SET status='partial',lease_owner=NULL,lease_expires_at=NULL
      WHERE slug=$1 AND lease_owner='review-active-resume'`, [original.task.externalId]);
  }
});

it("states missing original attachments in the rebuilt protected context and continues with available sources", async () => {
  const f = await fixture(); const original = await dispatch(f);
  await pause(f, original);
  await giveTaskTestCheckpoint(f, original.task.externalId);
  f.resourceRefs = [];
  const next = await nextParent(f);
  const stepKey = "missing-original-attachment";
  const call = await f.store.prepareTool(next.lease, { stepKey, tool: "delegate_task",
    input: { resumeTaskId: original.task.externalId }, sideEffect: true, replaySafe: false });
  await f.store.startTool(next.lease, call.id);
  const receipt = await next.capability.tool.execute(stepKey, { resumeTaskId: original.task.externalId }, new AbortController().signal);
  expect(receipt.details).toMatchObject({ status: "waiting_external" });
  const rebuilt = await f.delegated.result(f.ownerId, (receipt.details as { taskId: string }).taskId);
  expect(rebuilt.spec.context.evidence).toEqual([]);
  expect(rebuilt.contextPacket?.protectedInput.content).toContain("reference");
  expect(rebuilt.contextPacket?.protectedInput.content).toContain("无法核实");
});

it("passes original user constraints independently of the delegated objective and hashes the exact context sent to native", async () => {
  const buildSpec = vi.spyOn(await import("./context.js"), "buildDelegatedTaskSpec");
  try {
    const parts: AgentMessageInput["parts"] = [{ type: "text", text: "仅使用 2024 年前资料，核对灯的颜色；保留原文年份和出处。" }];
    const execute = vi.fn(async (_invocation: NativeTaskInvocation) => completed);
    const f = await fixture(execute, undefined, parts); const saved = await dispatch(f);
    await vi.waitFor(async () => expect((await f.delegated.result(f.ownerId, saved.task.externalId)).status).toBe("completed"));
    const request = execute.mock.calls[0]![0].request;
    expect(request.task).toBe("核对灯的颜色");
    expect(request.context).toContain("仅使用 2024 年前资料");
    expect(JSON.parse(request.context!)).toEqual({ parentContext: "已选择第一章与用户写作要求", userInput: parts });
    expect(buildSpec.mock.calls[0]![0].inputs).toMatchObject({ context: request.context });
    expect(request.outputSchema).toEqual({ type: "string", minLength: 1 });
    expect(request.systemPrompt).toContain("通过 yield 提交字符串");
    expect(buildSpec.mock.calls[0]![0]).toMatchObject({ outputContract: "general-research-text-v2", promptVersion: "general-research-v2" });
  } finally { buildSpec.mockRestore(); }
});

it("reconciles a persisted result into the original checkpoint and acknowledges only after parent persistence", async () => {
  const { observeDelegatedTask, acknowledgeDelegatedTask } = await helper();
  const execute = vi.fn(async () => completed); const f = await fixture(execute); const saved = await dispatch(f);
  await vi.waitFor(async () => expect((await f.delegated.result(f.ownerId, saved.task.externalId)).status).toBe("completed"));
  const run = await pause(f, saved);
  const observation = (await observeDelegatedTask(run, saved.task, f.delegated))!;
  expect(observation).toMatchObject({ state: "succeeded", receipt: { details: { value: completed.result, usage: [usage] } } });
  expect(JSON.stringify(observation)).not.toContain("/private/native");
  expect((await f.delegated.result(f.ownerId, saved.task.externalId)).deliveryStage).toBe("validated");
  expect(await f.store.reconcileExternalTask(run.ownerId, run.id, run.revision, saved.task.stepKey, observation)).toBe(true);
  await acknowledgeDelegatedTask(run, saved.task, observation, f.delegated);
  const resumed = (await f.store.readSnapshot(f.ownerId, f.input.sessionId)).runs[0]!;
  expect(resumed.status).toBe("queued");
  expect(resumed.checkpoint.messages).toEqual([expect.objectContaining({ toolCallId: "original-parent-call", details: expect.objectContaining({ value: completed.result }) })]);
  expect(await f.store.readEvents(f.ownerId, f.input.sessionId)).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "tool", payload: expect.objectContaining({ name: "agent_subtask", label: "资料核对", status: "succeeded" }) }),
  ]));
  expect((await f.delegated.result(f.ownerId, saved.task.externalId)).deliveryStage).toBe("consumed");
  expect(await observeDelegatedTask(run, saved.task, f.delegated)).toEqual(observation);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("returns a readable no-dispatch result when asked to resume a completed consumed task", async () => {
  const { observeDelegatedTask, acknowledgeDelegatedTask } = await helper();
  const execute = vi.fn(async () => completed);
  const f = await fixture(execute);
  const original = await dispatch(f);
  await vi.waitFor(async () => expect((await f.delegated.result(f.ownerId, original.task.externalId)).status).toBe("completed"));
  const originalRun = await pause(f, original);
  const observation = (await observeDelegatedTask(originalRun, original.task, f.delegated))!;
  expect(await f.store.reconcileExternalTask(originalRun.ownerId, originalRun.id, originalRun.revision,
    original.task.stepKey, observation)).toBe(true);
  await acknowledgeDelegatedTask(originalRun, original.task, observation, f.delegated);
  expect((await f.delegated.result(f.ownerId, original.task.externalId)).deliveryStage).toBe("consumed");
  const taskBefore = await f.delegated.result(f.ownerId, original.task.externalId);

  const next = await nextParent(f);
  const callId = "completed-task-resume";
  const toolInput = { resumeTaskId: original.task.externalId };
  const call = await f.store.prepareTool(next.lease, { stepKey: callId, tool: "delegate_task", input: toolInput,
    sideEffect: true, replaySafe: false });
  await f.store.startTool(next.lease, call.id);
  const bind = vi.spyOn(f.delegated, "bind");
  const record = vi.spyOn(f.store, "recordExternalTask");

  const receipt = await next.capability.tool.execute(callId, toolInput, new AbortController().signal);
  expect(receipt.details).toMatchObject({ status: "succeeded", summary: expect.stringContaining("资料核对已经完成") });
  await f.store.finishTool(next.lease, call.id, { status: "succeeded", receipt });

  expect(bind).not.toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(1);
  expect((await f.store.readRun(next.lease)).status).toBe("running");
  expect(await f.delegated.result(f.ownerId, original.task.externalId)).toMatchObject({
    status: "completed", deliveryStage: "consumed", attempt: taskBefore.attempt, epoch: taskBefore.epoch,
  });

  await f.store.finishRun(next.lease, { status: "succeeded", summary: "已使用已保存的核对结果" });
  const subsequent = await nextParent(f);
  const objectiveCallId = "subsequent-new-objective";
  const objectiveInput = { objective: "核对新的资料目标" };
  const objectiveCall = await f.store.prepareTool(subsequent.lease, { stepKey: objectiveCallId, tool: "delegate_task",
    input: objectiveInput, sideEffect: true, replaySafe: false });
  await f.store.startTool(subsequent.lease, objectiveCall.id);
  const objectiveReceipt = await subsequent.capability.tool.execute(objectiveCallId, objectiveInput, new AbortController().signal);
  await f.store.finishTool(subsequent.lease, objectiveCall.id, { status: "succeeded", receipt: objectiveReceipt });
  expect(objectiveReceipt.details).toMatchObject({ status: "waiting_external" });
  expect(objectiveReceipt.details).not.toHaveProperty("taskId", original.task.externalId);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  expect(execute).toHaveBeenCalledTimes(2);
});

it("still enforces owner authorization before returning a completed consumed result", async () => {
  const { observeDelegatedTask, acknowledgeDelegatedTask, createGeneralDelegationCapability } = await helper();
  const execute = vi.fn(async () => completed);
  const f = await fixture(execute);
  const original = await dispatch(f);
  await vi.waitFor(async () => expect((await f.delegated.result(f.ownerId, original.task.externalId)).status).toBe("completed"));
  const originalRun = await pause(f, original);
  const observation = (await observeDelegatedTask(originalRun, original.task, f.delegated))!;
  expect(await f.store.reconcileExternalTask(originalRun.ownerId, originalRun.id, originalRun.revision,
    original.task.stepKey, observation)).toBe(true);
  await acknowledgeDelegatedTask(originalRun, original.task, observation, f.delegated);
  const taskBefore = await f.delegated.result(f.ownerId, original.task.externalId);
  expect(taskBefore.deliveryStage).toBe("consumed");

  const next = await nextParent(f);
  const assertOwnerActive = vi.fn(async () => { throw new Error("OWNER_REVOKED"); });
  const guarded = createGeneralDelegationCapability({ lease: next.lease, input: next.input, store: f.store,
    service: f.delegated, capabilities: f.capabilities, selected: f.selected,
    context: "这是当前轮上下文，续跑必须保留原上下文", resourceRefs: f.resourceRefs, assertOwnerActive });
  const callId = "unauthorized-completed-task-resume";
  const toolInput = { resumeTaskId: original.task.externalId };
  const call = await f.store.prepareTool(next.lease, { stepKey: callId, tool: "delegate_task", input: toolInput,
    sideEffect: true, replaySafe: false });
  await f.store.startTool(next.lease, call.id);
  const bind = vi.spyOn(f.delegated, "bind");
  const record = vi.spyOn(f.store, "recordExternalTask");
  await expect(guarded.tool.execute(callId, toolInput, new AbortController().signal)).rejects.toThrow("OWNER_REVOKED");
  expect(assertOwnerActive).toHaveBeenCalledTimes(1);
  expect(bind).not.toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(await f.delegated.result(f.ownerId, original.task.externalId)).toMatchObject({
    status: "completed", deliveryStage: "consumed", attempt: taskBefore.attempt, epoch: taskBefore.epoch,
  });
});

it("cancels the real child and preserves partial usage without claiming completion", async () => {
  const { observeDelegatedTask } = await helper();
  const execute = vi.fn(async (invocation: NativeTaskInvocation) => {
    await new Promise<void>(resolve => invocation.signal.addEventListener("abort", () => resolve(), { once: true }));
    return completed;
  });
  const f = await fixture(execute); const saved = await dispatch(f); const run = await pause(f, saved);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  await f.store.requestCancel(f.ownerId, f.lease.id);
  const observation = await observeDelegatedTask({ ...run, cancelRequested: true }, saved.task, f.delegated);
  expect(observation).toMatchObject({ state: "cancelled", receipt: { details: { status: "cancelled", value: completed.result, usage: [usage] } } });
  expect((await f.delegated.result(f.ownerId, saved.task.externalId)).deliveryStage).not.toBe("consumed");
});

it("does not dispatch when parent linkage is missing", async () => {
  const execute = vi.fn(async () => completed); const f = await fixture(execute);
  await expect(f.capability.tool.execute("missing-ledger", { objective: "检查资料" }, new AbortController().signal)).rejects.toMatchObject({ code: "TOOL_STATE_CONFLICT" });
  expect(execute).not.toHaveBeenCalled();
});

it.each([{}, { objective: "检查资料", resumeTaskId: randomUUID() }, { objective: "检查资料", extra: true }, { objective: "  " }])
  ("requires exactly one valid delegate_task operation: %j", async args => {
    const execute = vi.fn(async () => completed); const f = await fixture(execute);
    await expect(f.capability.tool.execute("invalid-arguments", args, new AbortController().signal)).rejects.toThrow("SUBTASK_ARGUMENTS_INVALID");
    expect(execute).not.toHaveBeenCalled();
  });

it("checks the original owner authorization before creating a child", async () => {
  const execute = vi.fn(async () => completed);
  const f = await fixture(execute, async () => { throw new Error("OWNER_REVOKED"); });
  await expect(dispatch(f)).rejects.toThrow("OWNER_REVOKED");
  expect(execute).not.toHaveBeenCalled();
});

it("keeps the linked child authorized after releasing the parent lease", async () => {
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(async invocation => {
    await paused;
    await invocation.assertActive();
    await invocation.invoke("after-pause", "skoob_read_attachment", { attachmentId: "reference", revision: 1 }, invocation.signal);
    return completed;
  });
  const saved = await dispatch(f); await pause(f, saved); release();
  await vi.waitFor(async () => expect((await f.delegated.result(f.ownerId, saved.task.externalId)).status).toBe("completed"));
  expect(f.read).toHaveBeenCalledTimes(1);
});

it("rejects a substituted parent before observing or cancelling another linked task", async () => {
  const { observeDelegatedTask } = await helper();
  const f = await fixture(); const saved = await dispatch(f);
  const run = await pause(f, saved);
  const cancel = vi.spyOn(f.delegated, "cancel");
  await expect(observeDelegatedTask({ ...run, id: randomUUID(), cancelRequested: true }, saved.task, f.delegated)).rejects.toThrow("SUBTASK_PARENT_MISMATCH");
  expect(cancel).not.toHaveBeenCalled();
});

it.each(["  ", { summary: "完整但格式错误的结构化报告" }, { task: "来源比较", urls_read: ["https://example.invalid/source"], common_points: ["事实"] }])("preserves reports outside the text contract as partial: %j", async value => {
  const { observeDelegatedTask, acknowledgeDelegatedTask } = await helper();
  const f = await fixture(async () => ({ ...completed, result: value }));
  const saved = await dispatch(f); const run = await pause(f, saved);
  await vi.waitFor(async () => expect((await f.delegated.result(f.ownerId, saved.task.externalId)).status).toBe("partial"));
  const observation = (await observeDelegatedTask(run, saved.task, f.delegated))!;
  expect(observation).toMatchObject({ state: "failed", receipt: { details: { status: "partial", usage: [usage] } } });
  await acknowledgeDelegatedTask(run, saved.task, observation, f.delegated);
  expect((await f.delegated.result(f.ownerId, saved.task.externalId)).deliveryStage).toBe("received");
});

it("shows safe material categories and integer usage without native status text", async () => {
  const { observeDelegatedTask } = await helper();
  let emitted!: () => void; const ready = new Promise<void>(resolve => { emitted = resolve; });
  const f = await fixture(async invocation => {
    await invocation.onEvent!({ type: "progress", protocolVersion: 1, taskId: invocation.request.taskId, sequence: 1,
      status: "private chain of thought", currentTool: "skoob_read_attachment", requests: 2, tokens: 45 });
    emitted();
    await new Promise<void>(resolve => invocation.signal.addEventListener("abort", () => resolve(), { once: true }));
    return completed;
  });
  const saved = await dispatch(f); const run = await pause(f, saved); await ready;
  const observation = await observeDelegatedTask(run, saved.task, f.delegated);
  expect(observation).toEqual({ state: "running", summary: "正在核对附件原文 · 2 次模型请求 · 45 tokens" });
  expect(JSON.stringify(observation)).not.toContain("private chain");
  vi.spyOn(f.delegated.store, "latestProgress").mockResolvedValue({ currentTool: "private attachment title", requests: 1.5, tokens: -1 });
  expect(await observeDelegatedTask(run, saved.task, f.delegated)).toEqual({ state: "running", summary: "资料核对中" });
});
