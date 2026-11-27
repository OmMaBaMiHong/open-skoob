import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { GeneralAgentStore } from "../db/general-agent-store.js";
import type { AgentMessageInput } from "../agent/general/contracts.js";

let pool: Pool;
let store: GeneralAgentStore;
beforeAll(async () => {
  if (!process.env.SKOOB_DATABASE_URL) throw new Error("Real isolated PostgreSQL is required for general agent tests");
  const url = new URL(process.env.SKOOB_DATABASE_URL);
  if (!url.searchParams.get("options")?.includes("search_path=")) throw new Error("Test schema guard is required");
  pool = new Pool({ connectionString: url.toString(), max: 20 });
  store = new GeneralAgentStore(pool);
});
afterAll(async () => { await pool?.end(); });

async function session() {
  const owner = `general-test-${randomUUID()}`;
  return { owner, sessionId: (await store.createSession(owner, randomUUID())).sessionId };
}
it("counts crash recovery only until the next successfully committed tool result", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const lease = (await store.claimRun(runId, "progress", 60_000))!;
  await pool.query("UPDATE agent_run SET recovery_count=5 WHERE slug=$1", [runId]);
  const tool = await store.prepareTool(lease, { stepKey: "saved-progress", tool: "read_material", input: {}, sideEffect: false });
  await store.startTool(lease, tool.id);
  await store.finishTool(lease, tool.id, { status: "succeeded", receipt: { content: [{ type: "text", text: "新证据" }] } });
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  await store.recoverExpiredRuns();
  expect((await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === runId)?.status).toBe("queued");
});
it("recovers safe work after more than five worker losses without discarding its receipt", async () => {
  const { owner, sessionId } = await session();
  const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input);
  for (let attempt = 0; attempt < 7; attempt++) {
    const lease = (await store.claimRun(runId, `worker-${attempt}`, 60_000))!;
    expect(lease).not.toBeNull();
    const call = await store.prepareTool(lease, { stepKey: "safe-read", tool: "read_material", input: {}, sideEffect: false });
    await store.startTool(lease, call.id);
    await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
    await store.recoverExpiredRuns();
    expect((await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === runId)?.status).toBe("queued");
  }
  const lease = (await store.claimRun(runId, "recovered", 60_000))!;
  await store.saveRunCheckpoint(lease, {}, [input.messageId]);
  const call = await store.prepareTool(lease, { stepKey: "safe-read", tool: "read_material", input: {}, sideEffect: false });
  await store.startTool(lease, call.id);
  await store.finishTool(lease, call.id, { status: "succeeded", receipt: { text: "恢复成功" } });
  await store.finishRun(lease, { status: "succeeded", summary: "已完成" });
});

function message(sessionId: string, text = "你好"): AgentMessageInput {
  return { messageId: randomUUID(), sessionId, parts: [{ type: "text", text }],
    model: { service: "fixture", model: "raw-model:free" }, selectedSkillAssetIds: [],
    selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
}

it("keeps the confirmed workbench destination between initial and external completion events", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const callId = randomUUID();
  await store.appendEvent(owner, sessionId, runId, { type: "tool", payload: {
    callId, name: "tianwang_deconstruct_source", label: "拆书", status: "executing",
  } });
  await store.appendEvent(owner, sessionId, runId, { type: "tool", payload: {
    callId, name: "tianwang_deconstruct_source", label: "拆书", status: "succeeded",
    destination: { kind: "deconstruction", sourceId: "confirmed-book" },
  } });
  await store.appendEvent(owner, sessionId, runId, { type: "tool", payload: {
    callId, name: "deconstruction", label: "拆书", status: "succeeded",
  } });
  const snapshot = await store.readSnapshot(owner, sessionId, true);
  expect(snapshot.events.filter(event => event.type === "tool").map(event => event.payload)).toContainEqual(expect.objectContaining({
    destination: { kind: "deconstruction", sourceId: "confirmed-book" },
  }));
});

it("resolves execution through the explicitly selected resume model and keeps source context on the original dispatch", async () => {
  const { owner, sessionId } = await session();
  const sourceId = `general-${randomUUID()}`;
  const originalModel = { service: "removed-provider", model: "removed-model" };
  const selectedModelB = { service: "gaotk", model: "deepseek-flash" };
  const selectedModelC = { service: "gaotk", model: "current-model-c" };
  const trace = { source: { kind: "attachment", id: randomUUID(), revision: 1 }, scope: { kind: "chapters", chapterIds: ["chapter-1"] } };
  const promptRefs = [{ kind: "prompt-template" as const, id: randomUUID() }];

  const original = await store.submitMessage(owner, { ...message(sessionId, "开始拆书"), model: originalModel });
  const originalLease = (await store.claimRun(original.runId, "original-worker", 60_000))!;
  const originalCall = await store.prepareTool(originalLease, {
    stepKey: "original", tool: "tianwang_deconstruct_source", input: {}, sideEffect: true,
  });
  await store.startTool(originalLease, originalCall.id);
  await store.recordExternalTask(originalLease, { stepKey: "original", kind: "deconstruction", externalId: "original-job",
    resourceId: sourceId, metadata: { trace, model: originalModel, promptRefs } });
  await store.finishTool(originalLease, originalCall.id, { status: "succeeded", receipt: { status: "waiting_external" } });
  await store.pauseRun(originalLease, "waiting_external", "等待拆书");
  await store.requestCancel(owner, originalLease.id);
  const originalRun = (await store.readSnapshot(owner, sessionId)).runs[0]!;
  await store.reconcileExternalTask(owner, originalLease.id, originalRun.revision, "original", {
    state: "cancelled", summary: "已暂停", receipt: { content: [], details: { status: "cancelled" } },
  });

  const resumed = await store.submitMessage(owner, { ...message(sessionId, "继续拆书"), model: selectedModelB });
  const resumedLease = (await store.claimRun(resumed.runId, "resume-worker", 60_000))!;
  const resumeCall = await store.prepareTool(resumedLease, {
    stepKey: "resume", tool: "tianwang_resume_deconstruction", input: { sourceId }, sideEffect: true,
  });
  await store.startTool(resumedLease, resumeCall.id);
  await store.recordExternalTask(resumedLease, { stepKey: "resume", kind: "deconstruction", externalId: "resume-job",
    resourceId: sourceId, metadata: { trace, model: selectedModelB, promptRefs, operation: "resume" } });
  expect(await store.readExternalExecutionModel(owner, "deconstruction", sourceId)).toEqual(selectedModelB);

  const nextResumeCall = await store.prepareTool(resumedLease, {
    stepKey: "resume-again", tool: "tianwang_resume_deconstruction", input: { sourceId }, sideEffect: true,
  });
  await store.startTool(resumedLease, nextResumeCall.id);
  await store.recordExternalTask(resumedLease, { stepKey: "resume-again", kind: "deconstruction", externalId: "resume-job-again",
    resourceId: sourceId, metadata: { trace, model: selectedModelC, promptRefs, operation: "resume" } });

  // A fresh store models the server process after restart; the last resume in this run wins.
  const restartedStore = new GeneralAgentStore(pool);
  expect(await restartedStore.readExternalExecutionModel(owner, "deconstruction", sourceId)).toEqual(selectedModelC);
  const sourceContext = await store.readExternalConversation(owner, "deconstruction", sourceId);
  expect(sourceContext).toMatchObject({ sessionId, task: { externalId: "original-job", metadata: { model: originalModel, trace, promptRefs } } });
  // Resolving the report/source context does not switch execution back to the old service.
  expect(await restartedStore.readExternalExecutionModel(owner, "deconstruction", sourceId)).toEqual(selectedModelC);
});

it("lists only owned conversations with content, recovers titles and paginates without duplication", async () => {
  const { owner, sessionId } = await session();
  await store.submitMessage(owner, message(sessionId, "生成一张图片"));
  const second = await store.createSession(owner, randomUUID());
  await store.submitMessage(owner, message(second.sessionId, "拆解这本书"));
  await store.createSession(owner, randomUUID());
  const stranger = await session();
  await store.submitMessage(stranger.owner, message(stranger.sessionId, "别人的秘密"));
  const first = await store.listSessions(owner, 1);
  expect(first.sessions.map(s => s.title)).toEqual(["拆解这本书"]);
  expect(first.nextCursor).toBeTruthy();
  const next = await store.listSessions(owner, 1, first.nextCursor!);
  expect(next.sessions.map(s => s.id)).toEqual([sessionId]);
  expect(next.sessions[0]!.title).toBe("生成一张图片");
  expect(next.nextCursor).toBeNull();
});

it("creates a session once per owner/request and denies cross-user or unowned reads", async () => {
  const { owner, sessionId } = await session();
  const requestId = randomUUID();
  const [a, b] = await Promise.all([store.createSession(owner, requestId), store.createSession(owner, requestId)]);
  expect(a.sessionId).toBe(b.sessionId);
  await expect(store.readSnapshot("stranger", sessionId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(store.submitMessage("stranger", message(sessionId))).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("deduplicates 100 simultaneous submissions without losing or duplicating events", async () => {
  const { owner, sessionId } = await session();
  const input = message(sessionId, "拆书");
  const receipts = await Promise.all(Array.from({ length: 100 }, () => store.submitMessage(owner, input)));
  expect(new Set(receipts.map(row => row.runId)).size).toBe(1);
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.messages).toHaveLength(1);
  expect(snapshot.runs).toHaveLength(1);
  expect(snapshot.events.map(e => e.seq)).toEqual([1, 2]);
  expect(snapshot.cursor).toBe(2);
  // 老板裁决 2026-10-15：消息哈希不做拒绝闸——运行中改口返回原任务，已结束重发即重新触发。
  const active = await store.submitMessage(owner, { ...input, parts: [{ type: "text", text: "different" }] });
  expect(active.runId).toBe(receipts[0].runId);
  expect(active.status).toBe("queued");
});

it("resends on a failed run re-trigger a fresh run instead of being blocked", async () => {
  const { owner, sessionId } = await session();
  const first = await store.submitMessage(owner, message(sessionId, "继续前半段"));
  const lease = (await store.claimRun(first.runId, "worker", 60_000))!;
  await store.finishRun(lease, { status: "failed", summary: "余额不足" });
  const resent = await store.submitMessage(owner, { ...message(sessionId, "继续"), messageId: first.messageId });
  expect(resent.runId).not.toBe(first.runId);
  expect(resent.status).toBe("queued");
});

it("rejects unauthorized resource references before creating any message or run", async () => {
  const { owner, sessionId } = await session();
  await expect(store.submitMessage(owner, { ...message(sessionId), parts: [
    { type: "resource", ref: { kind: "attachment", id: "missing", revision: 1 } },
  ] })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.messages).toHaveLength(0);
  expect(snapshot.runs).toHaveLength(0);
  expect(snapshot.cursor).toBe(0);
});

it("allows only one worker to claim a run and fences cancelled completion", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const claims = await Promise.all([store.claimRun(runId, "w1", 60_000), store.claimRun(runId, "w2", 60_000)]);
  const lease = claims.find(Boolean)!;
  expect(claims.filter(Boolean)).toHaveLength(1);
  expect(lease.ownerId).toBe(owner);
  await store.requestCancel(owner, runId);
  await expect(store.finishRun(lease, { status: "succeeded", summary: "done" })).rejects.toMatchObject({ code: "RUN_CANCELLED" });
  await store.finishRun(lease, { status: "cancelled", summary: "已停止" });
  expect((await store.readSnapshot(owner, sessionId)).runs[0]?.status).toBe("cancelled");
});

it("serializes different runs from the same conversation", async () => {
  const { owner, sessionId } = await session();
  const first = await store.submitMessage(owner, message(sessionId, "first"));
  const second = await store.submitMessage(owner, message(sessionId, "second"));
  const claims = await Promise.all([store.claimRun(first.runId, "w1", 60_000), store.claimRun(second.runId, "w2", 60_000)]);
  expect(claims.filter(Boolean)).toHaveLength(1);
});

it("persists steering input into the active run and marks it applied only when consumed", async () => {
  const { owner, sessionId } = await session();
  const first = await store.submitMessage(owner, message(sessionId, "analyze"));
  const lease = (await store.claimRun(first.runId, "worker", 60_000))!;
  await store.consumeInputs(lease);
  const followup = message(sessionId, "重点讲反派");
  expect((await store.submitMessage(owner, followup)).runId).toBe(first.runId);
  const before = await store.readSnapshot(owner, sessionId);
  expect(before.events.some(e => e.type === "input_applied" && e.payload.messageId === followup.messageId)).toBe(false);
  const inbox = await store.consumeInputs(lease);
  expect(inbox.map(item => item.messageId)).toEqual([followup.messageId]);
  expect(await store.consumeInputs(lease)).toEqual([]);
  const after = await store.readSnapshot(owner, sessionId);
  expect(after.events.filter(e => e.type === "input_applied" && e.payload.messageId === followup.messageId)).toHaveLength(1);
});

it("writes ordered public events atomically even when multiple producers append", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  await Promise.all(Array.from({ length: 25 }, (_, i) => store.appendEvent(owner, sessionId, runId, {
    type: "status", payload: { status: "queued", summary: `event-${i}` },
  })));
  const events = await store.readEvents(owner, sessionId, 0);
  expect(events.map(e => e.seq)).toEqual(Array.from({ length: 27 }, (_, i) => i + 1));
  const replay = await store.readEvents(owner, sessionId, 20);
  expect(replay.map(e => e.seq)).toEqual([21, 22, 23, 24, 25, 26, 27]);
});

it("deduplicates logical tool steps and rejects a changed operation under the same key", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const lease = (await store.claimRun(runId, "worker", 60_000))!;
  const operation = { stepKey: "image-1", tool: "generate_image", input: { prompt: "moon" }, sideEffect: true };
  const first = await store.prepareTool(lease, operation);
  const again = await store.prepareTool(lease, operation);
  expect(first.id).toBe(again.id);
  await expect(store.prepareTool(lease, { ...operation, input: { prompt: "sun" } }))
    .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  await store.startTool(lease, first.id, "provider-request-1");
  await store.finishTool(lease, first.id, { status: "succeeded", receipt: { imageId: "real-image" } });
  expect((await store.prepareTool(lease, operation)).receipt).toEqual({ imageId: "real-image" });
});

it("recovers safe expired work but never repeats an unknown external side effect", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const old = (await store.claimRun(runId, "dead-worker", 60_000))!;
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  await store.recoverExpiredRuns();
  const next = (await store.claimRun(runId, "new-worker", 60_000))!;
  expect(next.epoch).toBeGreaterThan(old.epoch);
  await expect(store.finishRun(old, { status: "succeeded", summary: "stale" })).rejects.toMatchObject({ code: "LEASE_LOST" });
  const tool = await store.prepareTool(next, { stepKey: "external", tool: "generate_image", input: {}, sideEffect: true });
  await store.startTool(next, tool.id);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  await store.recoverExpiredRuns();
  expect((await store.readSnapshot(owner, sessionId)).runs[0]?.status).toBe("interrupted");
  expect((await store.readSnapshot(owner, sessionId)).events.filter(event => event.type === "tool").at(-1)?.payload).toMatchObject({ callId: tool.id, status: "unknown" });
  expect(await store.claimRun(runId, "cannot-repeat", 60_000)).toBeNull();
});

it("keeps a legacy completed tool receipt when its implementation becomes replay-safe", async () => {
  const { owner, sessionId } = await session(); const { runId } = await store.submitMessage(owner, message(sessionId));
  const lease = (await store.claimRun(runId, "worker", 60_000))!;
  const input = { stepKey: "legacy-deconstruction", tool: "tianwang_deconstruct_source", input: { source: "original" }, sideEffect: true };
  const first = await store.prepareTool(lease, input); await store.startTool(lease, first.id);
  await store.finishTool(lease, first.id, { status: "succeeded", receipt: { sourceId: "original", status: "waiting_external" } });
  const saved = await store.prepareTool(lease, { ...input, replaySafe: true });
  expect(saved.id).toBe(first.id); expect(saved.receipt).toEqual({ sourceId: "original", status: "waiting_external" });
  await expect(store.prepareTool(lease, { ...input, input: { source: "changed" }, replaySafe: true })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
});

it("commits the artifact and success together, with owned versioned content references", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const lease = (await store.claimRun(runId, "worker", 60_000))!;
  const id = randomUUID();
  await store.consumeInputs(lease);
  await store.finishRun(lease, { status: "succeeded", summary: "已生成报告", artifacts: [{
    id, revision: 1, kind: "report", title: "报告", storageRef: { kind: "inline", content: "actual report" }, sourceRefs: [], metadata: {},
  }] });
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.status).toBe("succeeded");
  expect(snapshot.artifacts[0]?.id).toBe(id);
  expect((await store.readArtifact(owner, id, 1)).storageRef).toEqual({ kind: "inline", content: "actual report" });
  await expect(store.readArtifact("stranger", id, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("makes repeated cancellation idempotent and blocks late public output", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const lease = (await store.claimRun(runId, "worker", 60_000))!;
  await store.requestCancel(owner, runId);
  const cursor = (await store.readSnapshot(owner, sessionId)).cursor;
  expect(await store.requestCancel(owner, runId)).toBe("cancelling");
  expect((await store.readSnapshot(owner, sessionId)).cursor).toBe(cursor);
  await expect(store.appendRunEvent(lease, { type: "message", payload: {
    messageId: randomUUID(), role: "assistant", parts: [{ type: "text", text: "late answer" }], final: true,
  } })).rejects.toMatchObject({ code: "RUN_CANCELLED" });
});

it("never strands concurrent follow-up input in a successfully completed run", async () => {
  for (let i = 0; i < 20; i++) {
    const { owner, sessionId } = await session();
    const { runId } = await store.submitMessage(owner, message(sessionId));
    const lease = (await store.claimRun(runId, "worker", 60_000))!;
    await store.consumeInputs(lease);
    const followup = message(sessionId, "补充要求");
    const [finished, submitted] = await Promise.allSettled([
      store.finishRun(lease, { status: "succeeded", summary: "done" }),
      store.submitMessage(owner, followup),
    ]);
    expect(submitted.status).toBe("fulfilled");
    const snapshot = await store.readSnapshot(owner, sessionId);
    if (finished.status === "fulfilled") {
      expect(submitted.status === "fulfilled" && submitted.value.runId).not.toBe(runId);
      expect(snapshot.runs).toHaveLength(2);
    } else {
      expect(finished.reason).toMatchObject({ code: "INPUT_PENDING" });
      expect((await store.consumeInputs(lease)).map(row => row.messageId)).toContain(followup.messageId);
    }
  }
});

it("rolls back artifacts, public events and terminal state when one artifact is invalid", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const lease = (await store.claimRun(runId, "worker", 60_000))!;
  await store.consumeInputs(lease);
  const before = await store.readSnapshot(owner, sessionId);
  const artifact = { id: randomUUID(), revision: 1, kind: "report" as const, title: "报告",
    storageRef: { kind: "inline", content: "actual text" }, sourceRefs: [], metadata: {} };
  await expect(store.finishRun(lease, { status: "succeeded", summary: "done", artifacts: [
    artifact, { ...artifact, id: randomUUID(), storageRef: {} },
  ] })).rejects.toMatchObject({ code: "INVALID_ARTIFACT" });
  const after = await store.readSnapshot(owner, sessionId);
  expect(after.artifacts).toEqual([]);
  expect(after.cursor).toBe(before.cursor);
  expect(after.runs[0]?.status).toBe("running");
});

it("atomically checkpoints an applied input with its public acknowledgement and never reapplies it", async () => {
  const { owner, sessionId } = await session();
  const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input);
  const lease = (await store.claimRun(runId, "worker", 60_000))!;
  expect((await store.readRunInputs(lease))[0]?.state).toBe("pending");
  await store.saveRunCheckpoint(lease, { messages: [{ role: "user", content: "你好" }] }, [input.messageId]);
  await store.saveRunCheckpoint(lease, { step: 2 }, [input.messageId]);
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.checkpoint.messages).toEqual([{ role: "user", content: "你好" }]);
  expect(snapshot.messages[0]?.state).toBe("applied");
  expect(snapshot.events.filter(event => event.type === "input_applied")).toHaveLength(1);
});

it("persists questions and deduplicates real answers while refusing stale or cancelled answers", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const lease = (await store.claimRun(runId, "worker", 60_000))!;
  await store.consumeInputs(lease);
  const question = await store.recordQuestion(lease, { callId: "q-call", question: "分析哪一本？", options: ["第一本", "第二本"] });
  expect(await store.recordQuestion(lease, { callId: "q-call", question: "分析哪一本？" })).toEqual(question);
  expect(await store.pauseRun(lease, "waiting_user", "等待回答")).toBe("waiting_user");
  await expect(store.answerQuestion(owner, runId, question.questionId, 99, message(sessionId, "第二本"))).rejects.toMatchObject({ code: "QUESTION_CHANGED" });
  const answer = message(sessionId, "第二本");
  expect((await store.answerQuestion(owner, runId, question.questionId, question.revision, answer)).status).toBe("queued");
  await store.answerQuestion(owner, runId, question.questionId, question.revision, answer);
  expect((await store.readSnapshot(owner, sessionId)).messages).toHaveLength(2);
  const next = (await store.claimRun(runId, "worker2", 60_000))!;
  await store.consumeInputs(next);
  const second = await store.recordQuestion(next, { callId: "q-call-2", question: "重点分析什么？" });
  await store.requestCancel(owner, runId);
  await expect(store.answerQuestion(owner, runId, second.questionId, second.revision, message(sessionId, "人物"))).rejects.toMatchObject({ code: "QUESTION_CLOSED" });
});

it("queues the exact newly selected model instead of steering it into an older model call", async () => {
  const { owner, sessionId } = await session();
  const initial = message(sessionId);
  const first = await store.submitMessage(owner, initial);
  await store.claimRun(first.runId, "worker", 60_000);
  const next = { ...message(sessionId, "换模型再试"), model: { service: "other-provider", model: "other-model:free" } };
  const receipt = await store.submitMessage(owner, next);
  expect(receipt.status).toBe("queued");
  expect(receipt.runId).not.toBe(first.runId);
  expect((await store.readSnapshot(owner, sessionId)).messages[1]?.model).toEqual(next.model);
});


it("fences successful completion while a durable question still needs an answer", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const lease = (await store.claimRun(runId, "question-gate", 60000))!;
  await store.consumeInputs(lease);
  const question = await store.recordQuestion(lease, { callId: "question-gate", question: "确认材料范围？" });
  await expect(store.finishRun(lease, { status: "succeeded", summary: "done" })).rejects.toMatchObject({ code: "QUESTION_PENDING" });
  expect((await store.readSnapshot(owner, sessionId)).events.some(event => event.type === "status" && event.payload.status === "succeeded")).toBe(false);
  await store.answerQuestion(owner, runId, question.questionId, question.revision, message(sessionId, "范围已确认"));
  await store.consumeInputs(lease);
  await store.finishRun(lease, { status: "succeeded", summary: "done" });
  expect((await store.readSnapshot(owner, sessionId)).runs[0]?.status).toBe("succeeded");
});

it("pages public history by run while retaining old active work and complete cumulative messages", async () => {
  const own = await session();
  const runIds: string[] = [];
  for (let i=0;i<25;i++) {
    const input=message(own.sessionId,`message-${i}`), submitted=await store.submitMessage(own.owner,input);
    const lease=(await store.claimRun(submitted.runId,`page-${i}`,60000))!;
    await store.saveRunCheckpoint(lease,{},[input.messageId]);
    for(let j=0;j<5;j++) await store.appendEvent(own.owner,own.sessionId,lease.id,{type:"message",payload:{messageId:`answer-${i}`,role:"assistant",parts:[{type:"text",text:`cumulative-${j}`}],final:j===4}});
    await store.finishRun(lease,{status:"succeeded",summary:"done"});runIds.push(lease.id);
  }
  const page=await store.readSnapshot(own.owner,own.sessionId,true);
  expect(page.runs).toHaveLength(20);expect(page.projected).toBe(true);expect(page.historyCursor).toBeTypeOf("number");
  expect(page.events.filter(e=>e.type==="message" && e.payload.messageId==="answer-24")).toHaveLength(2);
  const older=await store.readSnapshot(own.owner,own.sessionId,true,page.historyCursor!);
  expect(older.runs).toHaveLength(5);expect(older.historyCursor).toBeNull();
  expect(new Set([...page.runs,...older.runs].map(r=>r.id))).toEqual(new Set(runIds));
  await pool.query("UPDATE agent_run SET status='waiting_user' WHERE slug=$1",[runIds[0]]);
  expect((await store.readSnapshot(own.owner,own.sessionId,true)).runs.map(r=>r.id)).toContain(runIds[0]);
});
