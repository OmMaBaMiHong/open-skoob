import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { Model, Api } from "@earendil-works/pi-ai";
import type { AgentMessageInput, GeneralAttachmentService } from "@skoob/core";
import { GeneralAgentStore, GeneralAgentError, appendChatMessage, ensureChatSession, listChatMessages, type ChatSessionRecord, requirePool, type DatabasePool } from "@skoob/core/db";
import { hasCatalogDatabase } from "../test-helpers/pg-store.js";
import { registerSimulationTheaterRoutes } from "../simulation-theater/routes.js";
import { GeneralTheaterService } from "./theater.js";
import { GeneralAgentWorker } from "./worker.js";
import { createGeneralAgentRoutes } from "./routes.js";

const actor = vi.hoisted(() => vi.fn());
vi.mock("@skoob/core", async original => ({ ...await original<object>(), chatCompletion: actor, createLLMClient: () => ({ defaults: { temperature: 0.7, maxTokens: 400 } }) }));
vi.mock("../simulation-theater/cast.js", async original => ({ ...await original<object>(), loadCast: async () => [
  { uid: "real-zhao", name: "赵客", type: "", plotWeight: 90, persona: "原人物画像", bio: "", appearance: "", goal: "", conflict: "", abilities: "", relationships: "", growth: "", flowTags: [] },
  { uid: "real-qi", name: "齐亮", type: "", plotWeight: 80, persona: "原同伴画像", bio: "", appearance: "", goal: "", conflict: "", abilities: "", relationships: "", growth: "", flowTags: [] },
] }));
const owner = "theater-owner", bookId = "原剧场作品", uid = "user:original-group";
const headers = { "Content-Type": "application/json", "X-Owner": owner };
const model: Model<Api> = { id: "selected-actor-model", name: "fixture", provider: "fixture", api: "openai-completions", baseUrl: "http://unused.invalid", input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
let pool: DatabasePool, store: GeneralAgentStore, scene: ChatSessionRecord, service: GeneralTheaterService, old: Hono;
const broadcast = vi.fn(), sink = vi.fn(), director = vi.fn(async () => "next" as const), selected = vi.fn(async () => ({ client: { defaults: {} }, streamingClient: { defaults: {}, stream: true }, model: model.id }) as never);
const workers: GeneralAgentWorker[] = [];
const authorize = vi.fn(async (user: string, book: string) => { if (user !== owner || book !== bookId) throw new GeneralAgentError("NOT_YOUR_BOOK", "这不是你的书。", 403); });
function input(sessionId: string, action: "reply" | "autoplay" | "director_event" | "discuss" = "reply"): AgentMessageInput {
  return { messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "继续核对原来的线索" }], model: { service: "selected-channel", model: model.id },
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast", theater: { bookId, sessionUid: uid, action, memberNames: ["real-zhao", "real-qi"], max: 1 } };
}
async function run(message: AgentMessageInput) {
  const receipt = await store.submitMessage(owner, message), stream = vi.fn(() => { throw new Error("Unexpected assistant model"); });
  const worker = new GeneralAgentWorker(store, { runAsOwner: (_owner, work) => work(), resolve: async () => ({ projectRoot: "/unused", language: "zh", model, pipeline: {} as never }),
    prepare: async (lease, message) => (await service.prepare(lease, message))!, authorizedEffects: async () => ["read", "private_write"], streamFn: stream }, 1);
  workers.push(worker); await worker.tick();
  return { receipt, worker, stream };
}

describe.runIf(hasCatalogDatabase)("General theater with the original PG chat and durable worker", () => {
  beforeAll(async () => { pool = requirePool(); expect((await pool.query("SELECT current_schema() AS name")).rows[0].name).toBe("skoob_test"); store = new GeneralAgentStore(pool); });
  afterAll(async () => { await Promise.all(workers.map(worker => worker.stop()));  });
  beforeEach(async () => {
    await pool.query("TRUNCATE chat_session,chat_message,chat_participant,chat_read_state,agent_public_event,agent_tool_call,agent_input,agent_run,agent_session RESTART IDENTITY CASCADE"); vi.clearAllMocks(); actor.mockReset().mockResolvedValue({ content: "这条线索是原来的。" });
    scene = await ensureChatSession({ bookId, uid, kind: "custom", title: "原群" });
    old = new Hono();
    const operations = registerSimulationTheaterRoutes(old, { root: "/unused", loadCurrentProjectConfig: async () => ({ llm: { model: "legacy-model" } }) as never, broadcast, sinkTheater: sink, directorEvent: director });
    service = new GeneralTheaterService(store, operations, authorize, selected);
  });
  it("opens one owner-scoped conversation, importing only new chat seqs with real speakers and no runnable history", async () => {
    await appendChatMessage({ sessionId: scene.id, senderKind: "agent", senderRef: "real-zhao", senderName: "赵客", content: "原有发言", round: 3, action: "create_post" });
    const app = createGeneralAgentRoutes({ store, attachments: {} as GeneralAttachmentService, notify: vi.fn(), identify: async c => ({ userId: c.req.header("X-Owner") ?? null }), theaterConversation: (owner, book, uid) => service.conversation(owner, book, uid) });
    const path = `/api/v1/general-agent/theater/${encodeURIComponent(bookId)}/${encodeURIComponent(uid)}/conversation`;
    expect((await app.request(path, { method: "POST" })).status).toBe(401);
    const first = await app.request(path, { method: "POST", headers }); expect(first.status).toBe(200); const { sessionId } = await first.json();
    const again = await service.conversation(owner, bookId, uid); expect(again.sessionId).toBe(sessionId);
    await appendChatMessage({ sessionId: scene.id, senderKind: "system", senderName: "场记", content: "新场记" });
    await service.conversation(owner, bookId, uid);
    const snapshot = await store.readSnapshot(owner, sessionId), events = snapshot.events.filter(event => event.type === "message");
    expect(events).toHaveLength(2); expect(events[0]?.payload).toMatchObject({ sender: { id: "real-zhao", name: "赵客" }, presentation: { kind: "agent", round: 3, action: "create_post" } });
    expect(snapshot.messages).toEqual([]); expect(snapshot.runs.every(run => run.status === "succeeded")).toBe(true); expect(actor).not.toHaveBeenCalled();
    const cursor = await store.conversationImportCursor(owner, sessionId, `theater:${bookId}:${uid}`); expect(cursor).toBe(2);
    expect((await app.request(path, { method: "POST", headers: { "X-Owner": "stranger" } })).status).toBe(403);
    await expect(service.conversation(owner, bookId, "missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await pool.query("SELECT count(*)::int AS n FROM agent_session")).rows[0].n).toBe(1);
  });
  it("allows original theater discussion with a simulate book strategy only after real scene and account authorization", async () => {
    const { sessionId } = await service.conversation(owner, bookId, uid);
    const app = createGeneralAgentRoutes({ store, attachments: {} as GeneralAttachmentService, notify: vi.fn(), identify: async c => ({ userId: c.req.header("X-Owner") ?? null }),
      authorizeDomainInput: (owner, input) => service.authorizeInput(owner, input) });
    const message = { ...input(sessionId), creationStrategy: "simulate" };
    const send = (value: unknown, user = owner) => app.request(`/api/v1/general-agent/sessions/${sessionId}/messages`, { method: "POST", headers: { ...headers, "X-Owner": user }, body: JSON.stringify(value) });
    expect((await send(message)).status).toBe(202);
    expect((await send({ ...message, messageId: randomUUID() }, "stranger")).status).toBe(403);
    expect((await send({ ...message, messageId: randomUUID(), theater: { ...message.theater, sessionUid: "missing" } })).status).toBe(404);
    const snapshot = await store.readSnapshot(owner, sessionId); expect(snapshot.messages).toHaveLength(1); expect(snapshot.runs.filter(run => run.status === "queued")).toHaveLength(1);
    expect(actor).not.toHaveBeenCalled(); expect(director).not.toHaveBeenCalled();
  });
  it("executes the original reply once through the same tool ledger, preserving UID/history/model/SSE and avoiding a duplicate director bubble", async () => {
    await appendChatMessage({ sessionId: scene.id, senderKind: "agent", senderRef: "real-qi", senderName: "齐亮", content: "别忘了旧账本。" });
    const { sessionId } = await service.conversation(owner, bookId, uid), message = input(sessionId);
    actor.mockImplementationOnce(async (_client, _model, _messages, options) => { options.onTextDelta?.("这条线索"); return { content: "这条线索是原来的。" }; });
    const { receipt, worker, stream } = await run(message); await worker.waitForIdle();
    const messages = await listChatMessages(scene.id); expect(messages.map(message => message.senderKind)).toEqual(["agent", "user", "agent"]);
    expect(messages[1]?.meta.generalMessageId).toBe(message.messageId); expect(messages[2]).toMatchObject({ senderRef: "real-zhao", senderName: "赵客", content: "这条线索是原来的。" });
    expect(actor).toHaveBeenCalledOnce(); expect(actor.mock.calls[0]?.[1]).toBe(model.id); expect(JSON.stringify(actor.mock.calls[0]?.[2])).toContain("别忘了旧账本");
    expect(selected).toHaveBeenCalledExactlyOnceWith(message); expect(stream).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledWith("theater:message", expect.objectContaining({ groupId: uid, message: expect.objectContaining({ senderId: "real-zhao" }) }));
    const snapshot = await store.readSnapshot(owner, sessionId);
    expect(snapshot.events.filter(event => event.type === "message" && event.payload.messageId === message.messageId)).toHaveLength(1);
    const actorEvents = snapshot.events.filter(event => event.type === "message" && event.payload.messageId === messages[2]?.meta.generalMessageId);
    expect(actorEvents).toMatchObject([{ payload: { final: false, sender: { id: "real-zhao", name: "赵客" }, parts: [{ text: "这条线索" }] } },
      { payload: { final: true, sender: { id: "real-zhao" }, parts: [{ text: "这条线索是原来的。" }] } }]);
    expect(snapshot.runs.find(run => run.id === receipt.runId)?.status).toBe("succeeded");
    expect((await pool.query("SELECT logical_step_key,status FROM agent_tool_call WHERE run_id=$1", [receipt.runId])).rows).toEqual([{ logical_step_key: `domain:${message.messageId}`, status: "succeeded" }]);
  });
  it("keeps completed actor lines when stopped, cancels the active actor without fallback and never replays paid work", async () => {
    const { sessionId } = await service.conversation(owner, bookId, uid), message = input(sessionId); message.theater!.max = 2;
    let began!: () => void; const second = new Promise<void>(resolve => { began = resolve; });
    actor.mockReset().mockResolvedValueOnce({ content: "第一句已经完成。" }).mockImplementationOnce(async (_client, _model, _messages, options) => {
      options.onTextDelta?.("第二句没有完成，不能留下来"); began(); return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
    });
    const { receipt, worker, stream } = await run(message); await second; await store.requestCancel(owner, receipt.runId); await worker.waitForIdle();
    expect((await listChatMessages(scene.id)).map(message => message.content)).toEqual(["继续核对原来的线索", "第一句已经完成。"]);
    const snapshot = await store.readSnapshot(owner, sessionId); expect(snapshot.runs.find(run => run.id === receipt.runId)?.status).toBe("cancelled");
    const cleared = snapshot.events.filter(event => event.type === "message" && event.payload.sender?.id === "real-qi").at(-1);
    expect(cleared?.payload).toMatchObject({ final: true, parts: [] });
    expect(actor).toHaveBeenCalledTimes(2); expect(stream).not.toHaveBeenCalled(); await worker.tick(); await worker.waitForIdle(); expect(actor).toHaveBeenCalledTimes(2);
  });
  it("keeps original autoplay coordination, real UID and scene note, and retains the eight-line sink boundary", async () => {
    for (let index = 0; index < 7; index++) await appendChatMessage({ sessionId: scene.id, senderKind: "agent", senderRef: "real-qi", senderName: "齐亮", content: `旧线索${index}` });
    actor.mockReset().mockResolvedValueOnce({ content: '<scene>{"status":"continue","next":"real-zhao","cue":"核对证据","reason":"接上旧线索"}</scene>' }).mockResolvedValueOnce({ content: "这次查到了真正的新线索。" });
    const { sessionId } = await service.conversation(owner, bookId, uid), message = input(sessionId, "autoplay"); message.theater!.turns = 1;
    const { worker, receipt } = await run(message); await worker.waitForIdle();
    const rows = await listChatMessages(scene.id); expect(rows.at(-2)?.senderRef).toBe("real-zhao"); expect(rows.at(-1)).toMatchObject({ senderKind: "system", senderName: "场记" });
    expect(sink).toHaveBeenCalledOnce(); expect(sink).toHaveBeenCalledWith(expect.objectContaining({ runId: `theater-${uid}-0`, trajectory: expect.objectContaining({ agent_configs: expect.arrayContaining([expect.objectContaining({ agent_uid: "real-zhao" })]) }) }));
    expect((await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === receipt.runId)?.status).toBe("succeeded");
  });
  it("runs the original autoplay from an empty General goal without inventing a story target", async () => {
    const { sessionId } = await service.conversation(owner, bookId, uid);
    const message = input(sessionId, "autoplay"); message.parts = [{ type: "text", text: "" }]; message.theater!.turns = 1;
    const app = createGeneralAgentRoutes({ store, attachments: {} as GeneralAttachmentService, notify: vi.fn(), identify: async () => ({ userId: owner }) });
    const response = await app.request(`/api/v1/general-agent/sessions/${sessionId}/messages`, { method: "POST", headers, body: JSON.stringify(message) });
    expect(response.status).toBe(202);
    actor.mockReset().mockResolvedValueOnce({ content: '<scene>{"status":"continue","next":"real-zhao","cue":"自然推进冲突","reason":"接上现场"}</scene>' }).mockResolvedValueOnce({ content: "角色自然接下去的一句。" });
    const { worker, receipt, stream } = await run(message); await worker.waitForIdle();
    expect(stream).not.toHaveBeenCalled(); expect(actor).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(actor.mock.calls[0]?.[2])).toContain("这段戏没有指定目标");
    expect(JSON.stringify(actor.mock.calls[0]?.[2])).not.toContain("这段戏要演到：");
    const rows = await listChatMessages(scene.id); expect(rows.map(row => row.senderKind)).toEqual(["agent", "system"]);
    expect(rows[0]?.content).toBe("角色自然接下去的一句。");
    const snapshot = await store.readSnapshot(owner, sessionId); expect(snapshot.messages).toHaveLength(1);
    expect(snapshot.runs.find(run => run.id === receipt.runId)?.status).toBe("succeeded");
    for (const action of ["reply", "discuss", "director_event"]) {
      const rejected = await app.request(`/api/v1/general-agent/sessions/${sessionId}/messages`, { method: "POST", headers, body: JSON.stringify({ ...message, messageId: randomUUID(), theater: { ...message.theater, action } }) });
      expect(rejected.status).toBe(400);
    }
    expect((await store.readSnapshot(owner, sessionId)).messages).toHaveLength(1);
  });
  it("keeps the compatibility URL's response and uses the same reply implementation; failed generation preserves its director line", async () => {
    actor.mockReset().mockRejectedValue(new Error("模型余额不足"));
    const response = await old.request(`/api/v1/books/${encodeURIComponent(bookId)}/theater/sessions/${encodeURIComponent(uid)}/reply`, { method: "POST", headers, body: JSON.stringify({ content: "先保留导演这句", memberNames: ["real-zhao"] }) });
    expect(response.status).toBe(502); expect(await response.json()).toMatchObject({ replies: [], error: { code: "NO_REPLY", message: "角色没能开口：模型余额不足" } });
    expect((await listChatMessages(scene.id)).map(message => message.content)).toEqual(["先保留导演这句"]);
  });
  it("injects director events through the original service without an extra model and leaves discuss history idempotent", async () => {
    const { sessionId } = await service.conversation(owner, bookId, uid), event = input(sessionId, "director_event");
    const { worker, stream } = await run(event); await worker.waitForIdle(); expect(director).toHaveBeenCalledExactlyOnceWith(bookId, "继续核对原来的线索"); expect(actor).not.toHaveBeenCalled(); expect(stream).not.toHaveBeenCalled();
    const eventLines = await listChatMessages(scene.id);
    expect(eventLines).toHaveLength(2); expect(eventLines[0]).toMatchObject({ senderKind: "user", content: "【剧情事件】继续核对原来的线索", meta: { directorEvent: true, delivery: "next" } });
    expect(eventLines[1]).toMatchObject({ senderKind: "system", senderName: "剧场", content: "眼下没有在推演，已排进下一场开场" });
    const discuss = input(sessionId, "discuss"); discuss.theater!.groupName = "原仿真场景"; discuss.theater!.userMode = "guide"; discuss.theater!.mentions = ["real-zhao"];
    expect(await service.discussInstruction(discuss)).toBe("【仿真剧场 · 原仿真场景】\n在场角色：赵客、齐亮\n点名回应：real-zhao\n导演（指令）：继续核对原来的线索");
    const submitted = await store.submitMessage(owner, discuss), lease = (await store.claimRun(submitted.runId, "discuss-fixture", 60_000))!;
    expect(await service.prepare(lease, discuss)).toBeNull();
    await service.beforePrepare(lease, discuss); await service.beforePrepare(lease, discuss);
    await store.appendRunEvent(lease, { type: "message", payload: { messageId: "original-assistant-id", role: "assistant", parts: [{ type: "text", text: "原创作链完成后的回复" }], final: true } });
    await service.afterCompleted(lease, { inputs: [discuss], response: { text: "原创作链完成后的回复", messageId: "original-assistant-id" } });
    await service.afterCompleted(lease, { inputs: [discuss], response: { text: "原创作链完成后的回复", messageId: "original-assistant-id" } });
    const messages = await listChatMessages(scene.id); expect(messages).toHaveLength(4); expect(messages[3]).toMatchObject({ senderKind: "system", senderName: "剧场", meta: { relay: "agent-reply", generalMessageId: "original-assistant-id" } });
    expect((await store.readSnapshot(owner, sessionId)).events.filter(event => event.type === "message" && event.payload.messageId === "original-assistant-id")).toHaveLength(1);
  });
});
