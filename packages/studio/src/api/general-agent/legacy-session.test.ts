import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type Model, type Api, type AssistantMessage } from "@earendil-works/pi-ai";
import { GeneralAttachmentService, createAndPersistBookSession, appendManualSessionMessages, readTranscriptEvents, type AgentMessageInput } from "@skoob/core";
import { GeneralAgentStore, requirePool, type DatabasePool } from "@skoob/core/db";
import { runAsUser } from "../auth-context.js";
import { GeneralAgentWorker } from "./worker.js";
import { continueCanonicalBookSession, legacyMessageId, promoteLegacyBookSession, recoverCanonicalLegacyJob, appendLegacyBookSessionMessages, projectCanonicalBookSession, prepareLegacyBookConversation } from "./legacy-session.js";
let pool: DatabasePool, store: GeneralAgentStore;
const workers: GeneralAgentWorker[] = [];
beforeAll(() => { pool = requirePool(); store = new GeneralAgentStore(pool); });
afterAll(() => Promise.all(workers.map(worker => worker.stop())));
const model: Model<Api> = { id: "legacy-fixture", name: "Fixture", provider: "fixture", api: "openai-completions", baseUrl: "http://unused.invalid",
  input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

it("adopts the original transcript once and preserves paid receipts and metadata without replay", async () => {
  const owner = randomUUID(), sessionId = randomUUID();
  await pool.query("INSERT INTO agent_session(slug,owner_user_id,session_kind,book_id,title) VALUES($1,$2,'book','original','原会话')", [sessionId, owner]);
  await runAsUser(owner, () => appendManualSessionMessages(tmpdir(), sessionId, [
    { role: "user", content: "原要求", timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", id: "provider-call", name: "original_tool", arguments: { title: "原意图标题" } }], timestamp: 2 },
    { role: "toolResult", toolName: "original_tool", toolCallId: "provider-call", content: [{ type: "text", text: "付费完整结果不可放摘要" }], details: { original: true }, isError: true, timestamp: 3 },
    { role: "assistant", content: "原回复", senderId: "original-agent", senderName: "原专家", timestamp: 4 },
  ] as never, "原要求", { sessionKind: "book" }));
  const originalTranscript = await readTranscriptEvents(tmpdir(), sessionId);
  await Promise.all([promoteLegacyBookSession(store, tmpdir(), owner, sessionId), promoteLegacyBookSession(store, tmpdir(), owner, sessionId)]);
  expect(await readTranscriptEvents(tmpdir(), sessionId)).toEqual(originalTranscript);
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.messages).toHaveLength(0); expect(snapshot.runs).toHaveLength(1);
  expect(snapshot.events.some(event => JSON.stringify(event).includes("付费完整结果不可放摘要"))).toBe(false);
  const tool = snapshot.events.find(event => event.type === "tool")!;
  expect(tool.type === "tool" && tool.payload.status).toBe("failed");
  expect(await store.readToolReceipt(owner, sessionId, snapshot.runs[0]!.id, tool.type === "tool" ? tool.payload.callId : "")).toMatchObject({ status: "failed", receipt: { content: [{ text: "付费完整结果不可放摘要" }], details: { original: true }, args: { title: "原意图标题" } } });
  expect((await pool.query("SELECT book_id,title,session_kind FROM agent_session WHERE slug=$1", [sessionId])).rows[0]).toMatchObject({ book_id: "original", title: "原会话", session_kind: "book" });
  await expect(promoteLegacyBookSession(store, tmpdir(), randomUUID(), sessionId)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("preserves the earlier result and resource refs when a completed legacy request is resubmitted", async () => {
  const owner = randomUUID(), { sessionId } = await store.createSession(owner, randomUUID());
  const attachments = new GeneralAttachmentService(pool, tmpdir());
  const upload = await attachments.upload(owner, sessionId, { clientUploadId: randomUUID(), filename: "原资料.txt", stream: (async function* () { yield Buffer.from("原资料"); })() });
  await attachments.parse(owner, sessionId, upload.id, upload.revision);
  const streamFn = vi.fn(() => {
    const result: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "同一个队列已回答" }], api: model.api, provider: model.provider, model: model.id,
      stopReason: "stop", timestamp: Date.now(), usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message: result }); stream.end(); });
    return stream;
  });
  const worker = new GeneralAgentWorker(store, { runAsOwner: async (_owner, action) => action(), resolve: async () => ({ projectRoot: tmpdir(), language: "zh", model, pipeline: {} as never }),
    authorizedEffects: async () => ["read"], prepare: async () => ({ systemPrompt: "Follow the user", capabilities: [], domain: { maxTurns: 1 } }), streamFn }, 1);
  workers.push(worker);
  // Completed-message resubmission creates a fresh run under the 2026-10-15 policy.
  // Use the same polling lifecycle as the application when that run arrives during settlement.
  worker.start();
  const onAccepted = vi.fn(async (_receipt: unknown) => {});
  const input: Omit<AgentMessageInput, "parts"> = { sessionId, messageId: legacyMessageId(sessionId, "original-idempotency"), model: { service: "exact-custom-service", model: model.id },
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
  const options = { root: tmpdir(), ownerId: owner, service: { store, attachments, notify: () => { void worker.tick(); } }, input,
    instruction: "继续原要求", attachments: [], resourceRefs: [{ kind: "attachment" as const, id: upload.id, revision: upload.revision }], onAccepted };
  expect((await continueCanonicalBookSession(options)).responseText).toBe("同一个队列已回答");
  expect((await continueCanonicalBookSession(options)).responseText).toBe("同一个队列已回答");
  expect(streamFn).toHaveBeenCalledTimes(2);
  const recovered = await recoverCanonicalLegacyJob(store, owner, { kind: "general-agent", sessionId, runId: (onAccepted.mock.calls[0]?.[0] as { runId: string }).runId, messageId: input.messageId });
  expect(recovered).toMatchObject({ status: "completed", httpStatus: 200, response: { response: "同一个队列已回答", details: { generalRunId: expect.any(String) } } });
  expect(streamFn).toHaveBeenCalledTimes(2);
  expect(onAccepted.mock.calls[0]?.[0]).toMatchObject({ runId: expect.any(String), messageId: input.messageId });
  expect(onAccepted.mock.calls[1]?.[0]).toMatchObject({ runId: expect.any(String), messageId: input.messageId });
  expect((onAccepted.mock.calls[1]?.[0] as { runId: string }).runId).not.toBe((onAccepted.mock.calls[0]?.[0] as { runId: string }).runId);
  expect((await pool.query("SELECT count(*)::int AS count FROM agent_attachment WHERE session_id=$1", [sessionId])).rows[0].count).toBe(1);
});


it("keeps original explicit confirmed production after adoption in public history, receipts and the next model checkpoint", async () => {
  const owner = randomUUID(), sessionId = randomUUID();
  await pool.query("INSERT INTO agent_session(slug,owner_user_id,session_kind,title) VALUES($1,$2,'book-create','原建书会话')", [sessionId, owner]);
  await runAsUser(owner, () => appendManualSessionMessages(tmpdir(), sessionId, [
    { role: "user", content: "原建书意图", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "等待显式确认" }], timestamp: 2 },
  ] as never, "原建书意图", { sessionKind: "book-create" }));
  await promoteLegacyBookSession(store, tmpdir(), owner, sessionId);
  const paidAction = vi.fn(async () => ({ bookId: "original-confirmed-book",正文: "已付费的完整领域正文" }));
  await runAsUser(owner, async () => {
    await appendLegacyBookSessionMessages(store, tmpdir(), sessionId, [{ role: "user", content: "显式确认，开始原建书生产", timestamp: 3 }] as never, "显式确认", { sessionKind: "book-create" });
    const details = await paidAction(); // The existing explicit domain action, never a model input.
    await appendLegacyBookSessionMessages(store, tmpdir(), sessionId, [{ role: "assistant", content: [{ type: "text", text: "" }], timestamp: 4 }] as never, "", {
      sessionKind: "book-create", legacyDisplay: { toolExecutions: [{ id: "confirmed-once", tool: "create_book", label: "原建书", status: "completed", args: { title: "原确认书名" },
        result: "原建书已完成", details, startedAt: 3, completedAt: 4 }] },
    });
  });
  await promoteLegacyBookSession(store, tmpdir(), owner, sessionId); // Refresh/retry cannot duplicate confirmed work.
  const projected = await projectCanonicalBookSession(store, owner, { sessionId, sessionKind: "book-create", messages: [] } as never);
  expect(projected.messages.map(message => message.content).join("\n")).toContain("显式确认，开始原建书生产");
  expect(projected.messages.flatMap(message => message.toolExecutions ?? [])).toEqual([expect.objectContaining({ tool: "create_book", args: { title: "原确认书名" },
    result: "原建书已完成", details: { bookId: "original-confirmed-book",正文: "已付费的完整领域正文" } })]);
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(JSON.stringify(snapshot.events)).not.toContain("已付费的完整领域正文");
  const calls = snapshot.events.filter(event => event.type === "tool");
  expect(calls).toHaveLength(1);
  expect(await store.readToolReceipt(owner, sessionId, calls[0]!.runId, calls[0]!.type === "tool" ? calls[0]!.payload.callId : "")).toMatchObject({ receipt: { details: { 正文: "已付费的完整领域正文" }, args: { title: "原确认书名" } } });
  const streamFn = vi.fn((_selected: unknown, context: { messages: unknown[] }) => {
    expect(JSON.stringify(context.messages)).toContain("显式确认，开始原建书生产");
    expect(JSON.stringify(context.messages)).toContain("已付费的完整领域正文");
    const result: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "已读到原确认与完整结果" }], api: model.api, provider: model.provider, model: model.id,
      stopReason: "stop", timestamp: Date.now(), usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const stream = createAssistantMessageEventStream(); queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message: result }); stream.end(); }); return stream;
  });
  const worker = new GeneralAgentWorker(store, { runAsOwner: async (_owner, action) => action(), resolve: async () => ({ projectRoot: tmpdir(), language: "zh", model, pipeline: {} as never }),
    authorizedEffects: async () => ["read"], prepare: async () => ({ systemPrompt: "Follow the user", capabilities: [] }), streamFn }, 1);
  workers.push(worker);
  const next = await store.submitMessage(owner, { sessionId, messageId: randomUUID(), parts: [{ type: "text", text: "继续讨论已建的书" }], model: { service: "fixture", model: model.id },
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  await worker.tick(); await worker.waitForIdle();
  expect(paidAction).toHaveBeenCalledTimes(1); expect(streamFn).toHaveBeenCalledTimes(1);
  const completed = (await pool.query("SELECT status,checkpoint FROM agent_run WHERE slug=$1", [next.runId])).rows[0];
  expect(completed.status).toBe("succeeded");
  expect(JSON.stringify(completed.checkpoint.messages)).toContain("已付费的完整领域正文");
  expect((await pool.query("SELECT count(*)::int AS count FROM agent_input WHERE session_id=$1", [sessionId])).rows[0].count).toBe(1);
});

it("recovers concurrent confirmed output after an older active checkpoint saves, without replaying the domain or losing system identity", async () => {
  const owner = randomUUID(), sessionId = randomUUID();
  await pool.query("INSERT INTO agent_session(slug,owner_user_id,session_kind) VALUES($1,$2,'book')", [sessionId, owner]);
  await runAsUser(owner, () => appendManualSessionMessages(tmpdir(), sessionId, [{ role: "user", content: "原正文已确认", timestamp: 1 }] as never, "原正文已确认", { sessionKind: "book" }));
  await promoteLegacyBookSession(store, tmpdir(), owner, sessionId);
  const input: AgentMessageInput = { sessionId, messageId: randomUUID(), parts: [{ type: "text", text: "当前聊天尚未回复" }], model: { service: "fixture", model: model.id },
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
  const accepted = await store.submitMessage(owner, input), lease = (await store.claimRun(accepted.runId, "lost-original-worker", 60000))!;
  const before = await store.previousCheckpoint(owner, sessionId, lease.id);
  const messages = [...before.messages as unknown[], { role: "user", content: "当前聊天尚未回复", timestamp: 2, generalMessageId: input.messageId }];
  await store.saveRunCheckpoint(lease, { messages }, [input.messageId]);
  await runAsUser(owner, () => appendLegacyBookSessionMessages(store, tmpdir(), sessionId, [
    { role: "system", content: "原生产流程已结束", timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "" }], timestamp: 4 },
  ] as never, "", { sessionKind: "book", legacyDisplay: { toolExecutions: [{ id: "paid-result", tool: "original_paid_action", label: "原生产完成", status: "completed",
    args: { original: true }, result: "并发完成的原正文", details: { originalReceipt: "完整原账单" }, startedAt: 2, completedAt: 4 }] } }));
  // A late save from the already-running model must not erase the independent committed evidence.
  await store.saveRunCheckpoint(lease, { messages });
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [lease.id]);
  await store.recoverExpiredRuns();
  const seen: string[] = [];
  const streamFn = vi.fn((_selected: unknown, context: { messages: unknown[] }) => {
    seen.push(JSON.stringify(context.messages));
    const result: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "恢复后已读取原结果" }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const stream = createAssistantMessageEventStream(); queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message: result }); stream.end(); }); return stream;
  });
  const worker = new GeneralAgentWorker(store, { runAsOwner: async (_owner, action) => action(), resolve: async () => ({ projectRoot: tmpdir(), language: "zh", model, pipeline: {} as never }),
    authorizedEffects: async () => ["read"], prepare: async () => ({ systemPrompt: "Follow the user", capabilities: [], domain: { maxTurns: 1 } }), streamFn }, 1);
  workers.push(worker); await worker.tick(); await worker.waitForIdle();
  expect(streamFn).toHaveBeenCalledTimes(1); expect(seen[0]).toContain("并发完成的原正文"); expect(seen[0]).toContain("完整原账单");
  const completed = (await pool.query("SELECT status,checkpoint FROM agent_run WHERE slug=$1", [lease.id])).rows[0];
  expect(completed.status).toBe("succeeded");
  expect(completed.checkpoint.messages.filter((message: { role: string; toolName?: string }) => message.role === "toolResult" && message.toolName === "original_paid_action")).toHaveLength(1);
  await promoteLegacyBookSession(store, tmpdir(), owner, sessionId);
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.events.filter(event => event.type === "message" && event.payload.presentation?.kind === "system")).toEqual([expect.objectContaining({ payload: expect.objectContaining({ parts: [{ type: "text", text: "原生产流程已结束" }] }) })]);
  expect((await pool.query("SELECT count(*)::int AS count FROM agent_tool_call WHERE tool='original_paid_action'")).rows[0].count).toBe(1);
});

it("merges domain completion before the next turn of an already-running model using the same durable checkpoint", async () => {
  const owner = randomUUID(), sessionId = randomUUID();
  await pool.query("INSERT INTO agent_session(slug,owner_user_id,session_kind,general_contract_version) VALUES($1,$2,'book',1)", [sessionId, owner]);
  let turns = 0;
  const completeDomain = vi.fn(async () => runAsUser(owner, () => appendLegacyBookSessionMessages(store, tmpdir(), sessionId,
    [{ role: "assistant", content: [{ type: "text", text: "" }], timestamp: Date.now() }] as never, "", { sessionKind: "book", legacyDisplay: { toolExecutions: [
      { id: "domain-while-tool", tool: "paid_worldview", label: "原世界观", status: "completed", result: "正在聊天时完成的原世界观全文", args: {}, startedAt: 1, completedAt: 2 },
    ] } })));
  const capability = { available: true, effect: "read" as const, tool: { name: "wait_for_original", label: "原进度", description: "Read original progress",
    parameters: { type: "object", properties: {}, additionalProperties: false } as never, execute: async () => { await completeDomain(); return { content: [{ type: "text" as const, text: "原任务结果已保存" }], details: {} }; } } };
  const streamFn = vi.fn((_selected: unknown, context: { messages: unknown[] }) => {
    turns++;
    if (turns === 2) expect(JSON.stringify(context.messages)).toContain("正在聊天时完成的原世界观全文");
    const result: AssistantMessage = { role: "assistant", content: turns === 1 ? [{ type: "toolCall", id: "wait-original", name: capability.tool.name, arguments: {} }] : [{ type: "text", text: "已读取并发完成结果" }],
      api: model.api, provider: model.provider, model: model.id, stopReason: turns === 1 ? "toolUse" : "stop", timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const stream = createAssistantMessageEventStream(); queueMicrotask(() => { stream.push({ type: "done", reason: result.stopReason as "stop" | "toolUse", message: result }); stream.end(); }); return stream;
  });
  const worker = new GeneralAgentWorker(store, { runAsOwner: async (_owner, action) => action(), resolve: async () => ({ projectRoot: tmpdir(), language: "zh", model, pipeline: {} as never }),
    authorizedEffects: async () => ["read"], prepare: async () => ({ systemPrompt: "Follow the user", capabilities: [capability] }), streamFn }, 1);
  workers.push(worker);
  const accepted = await store.submitMessage(owner, { sessionId, messageId: randomUUID(), parts: [{ type: "text", text: "查看原任务结果" }], model: { service: "fixture", model: model.id },
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  await worker.tick(); await worker.waitForIdle();
  expect(turns).toBe(2); expect(completeDomain).toHaveBeenCalledTimes(1);
  const run = (await pool.query("SELECT status,checkpoint FROM agent_run WHERE slug=$1", [accepted.runId])).rows[0];
  expect(run.status).toBe("succeeded");
  expect(run.checkpoint.messages.filter((message: { role: string; toolName?: string }) => message.role === "toolResult" && message.toolName === "paid_worldview")).toHaveLength(1);
  expect(run.checkpoint.historyAppendAfter).toBeTruthy();
});


it.each(["ownerless-row", "transcript-only"] as const)("adopts %s once under the original first-owner rule without cloning or taking another owner's session", async shape => {
  const owner = randomUUID(), other = randomUUID(), sessionId = randomUUID(), bookId = `original-ownerless-book-${randomUUID()}`;
  await createAndPersistBookSession(tmpdir(), bookId, sessionId, "book");
  await appendManualSessionMessages(tmpdir(), sessionId, [{ role: "user", content: "原无主会话完整正文", timestamp: 1 }] as never, "原无主会话完整正文", { sessionKind: "book" });
  const transcript = await readTranscriptEvents(tmpdir(), sessionId);
  await pool.query("UPDATE agent_session SET owner_user_id=NULL WHERE slug=$1", [sessionId]);
  if (shape === "transcript-only") await pool.query("DELETE FROM agent_session WHERE slug=$1", [sessionId]);
  expect((await pool.query("SELECT count(*)::int AS count FROM agent_session_event WHERE session_id=$1", [sessionId])).rows[0].count).toBe(transcript.length);
  if (shape === "ownerless-row") expect(await prepareLegacyBookConversation(store, tmpdir(), owner, bookId)).toBe(sessionId);
  const claims = await Promise.allSettled([promoteLegacyBookSession(store, tmpdir(), owner, sessionId), promoteLegacyBookSession(store, tmpdir(), other, sessionId)]);
  expect(claims.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
  expect(claims[1]).toMatchObject({ reason: { code: "NOT_FOUND" } });
  expect((await pool.query("SELECT owner_user_id,general_contract_version,book_id,session_kind FROM agent_session WHERE slug=$1", [sessionId])).rows[0]).toMatchObject({ owner_user_id: owner, general_contract_version: 1, book_id: bookId, session_kind: "book" });
  expect(await readTranscriptEvents(tmpdir(), sessionId)).toEqual(transcript);
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs).toHaveLength(1); expect(JSON.stringify(snapshot.events)).toContain("原无主会话完整正文");
  await expect(store.readSnapshot(other, sessionId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await pool.query("SELECT count(*)::int AS count FROM agent_input WHERE session_id=$1", [sessionId])).rows[0].count).toBe(0);
});

it("does not create an empty missing session or claim a session already owned by another account", async () => {
  const owner = randomUUID(), foreign = randomUUID(), missing = randomUUID(), owned = randomUUID(), privateGeneral = randomUUID();
  await expect(promoteLegacyBookSession(store, tmpdir(), owner, missing)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await pool.query("SELECT slug FROM agent_session WHERE slug=$1", [missing])).rowCount).toBe(0);
  await pool.query("INSERT INTO agent_session(slug,owner_user_id,session_kind) VALUES($1,$2,'book')", [owned, foreign]);
  await appendManualSessionMessages(tmpdir(), owned, [{ role: "user", content: "他人原会话", timestamp: 1 }] as never, "他人原会话", { sessionKind: "book" });
  await expect(promoteLegacyBookSession(store, tmpdir(), owner, owned)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await pool.query("SELECT owner_user_id,general_contract_version FROM agent_session WHERE slug=$1", [owned])).rows[0]).toMatchObject({ owner_user_id: foreign, general_contract_version: null });
  await pool.query("INSERT INTO agent_session(slug,owner_user_id,session_kind,general_contract_version) VALUES($1,NULL,'general',1)", [privateGeneral]);
  await expect(promoteLegacyBookSession(store, tmpdir(), owner, privateGeneral)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await pool.query("SELECT owner_user_id FROM agent_session WHERE slug=$1", [privateGeneral])).rows[0].owner_user_id).toBeNull();
});
