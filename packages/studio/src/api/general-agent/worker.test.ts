import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type Model, type Api, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { GENERAL_RUN_MAX_RETRIES, GeneralAgentError, GeneralAgentStore, requirePool, type DatabasePool } from "@skoob/core/db";
import { GeneralArtifactService, createGeneralQuestionTool, createGeneralContextTransform, generalTextResult, type AgentMessageInput, type GeneralCapability } from "@skoob/core";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { GeneralAgentWorker, type GeneralWorkerHost } from "./worker.js";
import { GeneralAgentService } from "./service.js";
import { UserMemory } from "@skoob/core";

let pool: DatabasePool;
let store: GeneralAgentStore;
const workers: GeneralAgentWorker[] = [];
beforeAll(async () => {
  const url = new URL(process.env.SKOOB_DATABASE_URL!);
  if (!url.searchParams.get("options")?.includes("search_path=")) throw new Error("Real isolated PostgreSQL schema required");
  pool = requirePool(); store = new GeneralAgentStore(pool);
});
beforeEach(async () => {
  // The queue is global by design. Reset only the isolated test schema's new
  // general-agent fixtures so another test's queued task cannot be claimed here.
  expect((await pool.query("SELECT current_schema() AS schema")).rows[0]?.schema).toMatch(/^skoob_(?:test|retry_[a-z0-9_]+)$/);
  await pool.query("TRUNCATE agent_public_event,agent_tool_call,agent_input,agent_run,agent_artifact,agent_workspace,agent_attachment_segment,agent_attachment");
});
afterAll(async () => { await Promise.all(workers.map(worker => worker.stop())); });
const model: Model<Api> = { id: "worker-fixture", name: "Fixture", provider: "fixture", api: "openai-completions",
  baseUrl: "http://unused.invalid", input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function assistant(content: AssistantMessage["content"]): AssistantMessage {
  return { role: "assistant", content, model: model.id, api: model.api, provider: model.provider, usage,
    stopReason: content.some(c => c.type === "toolCall") ? "toolUse" : "stop", timestamp: Date.now() };
}
function message(sessionId: string, text = "分析这份材料"): AgentMessageInput {
  return { messageId: randomUUID(), sessionId, parts: [{ type: "text", text }], model: { service: "fixture", model: model.id },
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
}
async function session() {
  const owner = randomUUID();
  return { owner, sessionId: (await store.createSession(owner, randomUUID())).sessionId };
}
function host(answer: (context: Context) => AssistantMessage["content"], capabilities: GeneralCapability[] = []): GeneralWorkerHost {
  return {
    runAsOwner: async (_owner, action) => action(),
    resolve: async (_lease, input) => { expect(input.model.model).toBe(model.id); return { projectRoot: tmpdir(), language: "zh", model, pipeline: {} as never }; },
    prepare: async () => ({ systemPrompt: "Follow the user and use owned tools", capabilities }),
    authorizedEffects: async () => ["read", "private_write"],
    streamFn: (_model, context) => {
      const output = assistant(answer({ systemPrompt: getCurrentSystemPrompt(context.messages), tools: getCurrentTools(context.messages),
        messages: context.messages.filter(message => message.role !== "system") }));
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: "start", partial: output }); stream.push({ type: "done", reason: output.stopReason as "stop" | "toolUse", message: output }); stream.end(); });
      return stream;
    },
  };
}
function worker(h: GeneralWorkerHost) { const w = new GeneralAgentWorker(store, h, 1); workers.push(w); return w; }
function read(execute: GeneralCapability["tool"]["execute"]): GeneralCapability {
  return { available: true, effect: "read", tool: { name: "read_attachment", label: "读取原文", description: "Read original text",
    parameters: { type: "object", properties: { attachmentId: { type: "string" } }, required: ["attachmentId"], additionalProperties: false } as GeneralCapability["tool"]["parameters"], execute } };
}
const toolCall = { type: "toolCall" as const, id: "stable-read-step", name: "read_attachment", arguments: { attachmentId: "a1" } };

it("ordinary Skill execution consumes persisted user memory in a new session and settles its sourced result", async () => {
  const own = await session();
  const quote = "记住我的创作偏好：喜欢慢热感情线。";
  const service = new GeneralAgentService(pool, tmpdir(), { resolve: async () => ({ projectRoot: tmpdir(), language: "zh", model, pipeline: {} as never }) });
  const first = message(own.sessionId, quote);
  const submitted = await store.submitMessage(own.owner, first);
  const lease = (await store.claimRun(submitted.runId, "remember-fixture", 60000))!;
  const prepared = await service.prepare(lease, first);
  await prepared.capabilities.find(cap => cap.tool.name === "retain_user_memory")!.tool.execute("remember", { key: "感情线", quote, kind: "preference" });
  await store.saveRunCheckpoint(lease, {}, [first.messageId]);
  await store.finishRun(lease, { status: "succeeded", summary: "已记住" });
  const skill = (await pool.query("INSERT INTO asset(type,slug,title,creator_user_id) VALUES('skill',$1,'原感情线分析Skill',$2) RETURNING id::text", [randomUUID(), own.owner])).rows[0].id;
  await pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md','根据原文分析感情线节奏。')", [skill]);
  const nextSession = (await store.createSession(own.owner, randomUUID())).sessionId;
  const next = { ...message(nextSession, "请用所选Skill按我的偏好分析感情线。"), selectedSkillAssetIds: [skill] };
  const nextRun = await store.submitMessage(own.owner, next);
  const base = host(context => {
    const results = context.messages.filter(message => message.role === "toolResult");
    if (!results.some(result => result.toolName === "load_skill")) return [{ type: "toolCall", id: "load-method", name: "load_skill", arguments: { assetId: skill, version: 1 } }];
    if (!results.some(result => result.toolName === "search_user_memory")) return [{ type: "toolCall", id: "recall", name: "search_user_memory", arguments: { query: "慢热" } }];
    const found = results.find(result => result.toolName === "search_user_memory")!;
    if (!results.some(result => result.toolName === "read_user_memory")) return [{ type: "toolCall", id: "detail", name: "read_user_memory", arguments: { revisionId: JSON.parse(found.content.filter(part => part.type === "text").map(part => part.text).join("")).items[0].revisionId } }];
    const detail = results.find(result => result.toolName === "read_user_memory")!;
    expect(JSON.stringify(detail.content)).toContain(quote);
    return [{ type: "text", text: "按你的慢热偏好分析：先建立信任，再安排升温。" }];
  });
  const w = worker({ ...base, prepare: (lease, input) => service.prepare(lease, input), afterCompleted: lease => new UserMemory(pool, lease.ownerId).recordTask(lease.id) });
  await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(own.owner, nextSession)).runs.find(run => run.id === nextRun.runId)?.status).toBe("succeeded");
  const memory = new UserMemory(pool, own.owner);
  expect(await memory.recall("升温")).toContain("先建立信任");
  await memory.recordTask(nextRun.runId);
  expect((await memory.freeze()).entries.filter(entry => entry.logicalKey.startsWith("user:experience:")).length).toBe(1);
  await service.stop();
});

it.each([39, 40])("continues work without a turn ceiling after %s checkpointed model turns", async used => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input); const old = (await store.claimRun(runId, "budget-crash", 60000))!;
  const history: AgentMessage[] = [{ role: "user", content: "分析", timestamp: 1, generalMessageId: input.messageId } as AgentMessage];
  for (let n = 0; n < used; n++) {
    const call = { ...toolCall, id: `previous-${n}` };
    history.push(assistant([{ type: "text", text: `已收集第 ${n} 份证据` }, call]), {
      role: "toolResult", toolCallId: call.id, toolName: call.name, ...generalTextResult({ text: `证据 ${n}` }), isError: false, timestamp: n + 2,
    });
  }
  await store.saveRunCheckpoint(old, { messages: history }, [input.messageId]);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const answer = vi.fn((context: Context) => {
    const count = context.messages.filter(message => message.role === "toolResult").length;
    return count >= 42 ? [{ type: "text" as const, text: "证据齐全，任务完成" }]
      : [{ ...toolCall, id: `continued-${count}` }];
  });
  let calls = used;
  const execute = vi.fn(async () => generalTextResult({ text: `新证据 ${++calls}` }));
  const w = worker(host(answer, [read(execute)])); await w.tick(); await w.waitForIdle();
  if ((await store.readSnapshot(owner, sessionId)).runs[0]?.status === "queued") {
    await w.tick(); await w.waitForIdle();
  }
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(execute).toHaveBeenCalledTimes(42 - used);
  expect(snapshot.runs[0]).toMatchObject({ status: "succeeded" });
  expect((snapshot.runs[0]!.checkpoint.messages as AgentMessage[]).slice(0, history.length)).toEqual(history);
});

it("lets the agent correct ordinary write errors and the same error message after changed arguments", async () => {
  const { owner, sessionId } = await session(); await store.submitMessage(owner, message(sessionId));
  let calls = 0;
  const execute = vi.fn(async () => { if (++calls < 4) throw new GeneralAgentError("INVALID_TARGET", "目标不匹配", 400); return generalTextResult({ saved: true }); });
  const answer = vi.fn((context: Context) => {
    const count = context.messages.filter(message => message.role === "toolResult").length;
    return count < 4 ? [{ ...toolCall, id: `fix-${count}`, arguments: { attachmentId: `candidate-${count}` } }]
      : [{ type: "text" as const, text: "已纠正并保存" }];
  });
  const w = worker(host(answer, [{ ...read(execute), effect: "private_write" }]));
  await w.tick(); await w.waitForIdle();
  expect(execute).toHaveBeenCalledTimes(4);
  expect((await store.readSnapshot(owner, sessionId)).runs[0]?.status).toBe("succeeded");
});

it("does not charge a new run for the previous run's checkpointed turns", async () => {
  const { owner, sessionId } = await session(); const first = message(sessionId);
  const { runId } = await store.submitMessage(owner, first); const old = (await store.claimRun(runId, "previous-run", 60000))!;
  await store.saveRunCheckpoint(old, { messages: [
    { role: "user", content: "上一个任务", timestamp: 1, generalMessageId: first.messageId },
    ...Array.from({ length: 40 }, () => assistant([{ type: "text", text: "旧任务内容" }])),
  ] }, [first.messageId]);
  await store.finishRun(old, { status: "succeeded", summary: "旧任务已完成" });
  const next = await store.submitMessage(owner, message(sessionId, "新的任务"));
  const answer = vi.fn(() => [{ type: "text" as const, text: "新任务完成" }]);
  const w = worker(host(answer)); await w.tick(); await w.waitForIdle();
  expect(answer).toHaveBeenCalledOnce();
  expect((await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === next.runId)?.status).toBe("succeeded");
});

it.each([false, true])("continues a length-limited answer and delivers the preserved text (recovery=%s)", async recovery => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input);
  const partial = { ...assistant([{ type: "text", text: "已经完成的部分分析" }]), stopReason: "length" as const };
  const h = host(() => []);
  const stream = vi.fn(() => {
    const result = createAssistantMessageEventStream();
    const output = recovery || stream.mock.calls.length > 1 ? assistant([{ type: "text", text: "接续完成的后半段" }]) : partial;
    queueMicrotask(() => { result.push({ type: "done", reason: output.stopReason as "stop" | "length", message: output }); result.end(); });
    return result;
  });
  h.streamFn = stream;
  if (recovery) {
    const old = (await store.claimRun(runId, "length-crash", 60000))!;
    await store.saveRunCheckpoint(old, { messages: [
      { role: "user", content: "分析", timestamp: 1, generalMessageId: input.messageId }, partial,
    ] }, [input.messageId], [{ type: "message", payload: { messageId: "partial", role: "assistant", parts: [{ type: "text", text: "已经完成的部分分析" }], final: false } }]);
    await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  }
  const w = worker(h); await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]).toMatchObject({ status: "succeeded" });
  expect(snapshot.runs[0]!.checkpoint.messages).toContainEqual(partial);
  expect(snapshot.events.some(event => event.type === "message" && event.payload.final === false
    && JSON.stringify(event.payload.parts).includes("已经完成的部分分析"))).toBe(true);
  expect(snapshot.events).toContainEqual(expect.objectContaining({ type: "message", payload: expect.objectContaining({
    final: true, parts: [{ type: "text", text: "已经完成的部分分析接续完成的后半段" }],
  }) }));
  expect(stream).toHaveBeenCalledTimes(recovery ? 1 : 2);
});

it.each([false, true])("recovers truncated tool calls without executing salvaged arguments or repeating committed effects (recorded=%s)", async recorded => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input); const old = (await store.claimRun(runId, "truncated-crash", 60000))!;
  await store.saveRunCheckpoint(old, { messages: [
    { role: "user", content: "核对材料", timestamp: 1, generalMessageId: input.messageId },
    { ...assistant([toolCall]), stopReason: "length" },
  ] }, [input.messageId]);
  if (recorded) {
    const call = await store.prepareTool(old, { stepKey: toolCall.id, tool: toolCall.name, input: toolCall.arguments, sideEffect: true });
    await store.startTool(old, call.id);
    await store.finishTool(old, call.id, { status: "succeeded", receipt: generalTextResult({ saved: true }) });
  }
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const execute = vi.fn(async () => generalTextResult({ saved: true }));
  const answer = vi.fn((context: Context) => {
    expect(context.messages.find(message => message.role === "toolResult")).toMatchObject({ isError: !recorded });
    return [{ type: "text" as const, text: "已根据截断反馈调整方案" }];
  });
  const w = worker(host(answer, [{ ...read(execute), effect: "private_write" }])); await w.tick(); await w.waitForIdle();
  expect(execute).not.toHaveBeenCalled();
  expect(answer).toHaveBeenCalledOnce();
  expect((await store.readSnapshot(owner, sessionId)).runs[0]?.status).toBe("succeeded");
  expect((await pool.query("SELECT slug FROM agent_tool_call WHERE run_id=$1", [runId])).rowCount).toBe(recorded ? 1 : 0);
});

it.each(["stop", "length"] as const)("keeps committed artifact bytes readable when recovering a %s final response", async stopReason => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input); const old = (await store.claimRun(runId, "artifact-final", 60000))!;
  const artifacts = new GeneralArtifactService(pool, tmpdir());
  const bytes = Buffer.from("已核对的资料与来源 https://example.com/evidence");
  const call = await store.prepareTool(old, { stepKey: toolCall.id, tool: toolCall.name, input: toolCall.arguments, sideEffect: false });
  await store.startTool(old, call.id);
  const artifact = await artifacts.stage(old, toolCall.id, { kind: "report", title: "资料", filename: "report.md", mimeType: "text/markdown", bytes, sourceRefs: [] });
  const ref = { id: artifact.id, revision: artifact.revision, kind: artifact.kind, title: artifact.title };
  const receipt = generalTextResult({ artifacts: [ref] });
  await store.finishTool(old, call.id, { status: "succeeded", receipt, artifacts: [artifact] });
  await store.saveRunCheckpoint(old, { messages: [
    { role: "user", content: "分析", timestamp: 1, generalMessageId: input.messageId }, assistant([toolCall]),
    { role: "toolResult", toolCallId: toolCall.id, toolName: toolCall.name, ...receipt, isError: false, timestamp: 2 },
    { ...assistant([]), stopReason },
  ] }, [input.messageId]);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const answer = vi.fn(() => []); const w = worker(host(answer)); await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.status).toBe("succeeded");
  expect((await artifacts.read(owner, sessionId, ref.id, ref.revision)).bytes).toEqual(bytes);
  expect(snapshot.runs[0]?.checkpoint.messages).toContainEqual(expect.objectContaining({ role: "toolResult", details: { artifacts: [ref] } }));
  expect(answer).toHaveBeenCalledTimes(stopReason === "stop" ? 0 : 1);
});

it("publishes real model activity before public text without exposing reasoning", async () => {
  const { owner, sessionId } = await session();
  await store.submitMessage(owner, message(sessionId));
  const stream = createAssistantMessageEventStream();
  const h = host(() => []);
  h.streamFn = () => stream;
  const w = worker(h);
  await w.tick();
  try {
    await vi.waitFor(async () => {
      const { events } = await store.readSnapshot(owner, sessionId);
      expect(events).toContainEqual(expect.objectContaining({ type: "status", payload: { status: "running", summary: "正在等待模型响应" } }));
    });
    const partial = assistant([{ type: "thinking", thinking: "private reasoning" }]);
    stream.push({ type: "start", partial });
    stream.push({ type: "thinking_delta", contentIndex: 0, delta: "private reasoning", partial });
    await vi.waitFor(async () => {
      const { events } = await store.readSnapshot(owner, sessionId);
      expect(events).toContainEqual(expect.objectContaining({ type: "status", payload: { status: "running", summary: "模型正在思考 · 已接收 17 字" } }));
      expect(JSON.stringify(events)).not.toContain("private reasoning");
    });
  } finally {
    stream.push({ type: "done", reason: "stop", message: assistant([{ type: "text", text: "分析完成" }]) });
    stream.end();
    await w.waitForIdle();
  }
});

it("publishes partial public text before completion and replaces the same message on replay", async () => {
  const { owner, sessionId } = await session();
  await store.submitMessage(owner, message(sessionId));
  const stream = createAssistantMessageEventStream();
  const h = host(() => []);
  h.streamFn = () => stream;
  const w = worker(h);
  await w.tick();
  const partial = assistant([{ type: "thinking", thinking: "private reasoning" }, { type: "text", text: "已经读到开篇" }]);
  stream.push({ type: "start", partial });
  stream.push({ type: "text_delta", contentIndex: 1, delta: "已经读到开篇", partial });
  try {
    await vi.waitFor(async () => {
      const events = (await store.readSnapshot(owner, sessionId)).events.filter(e => e.type === "message" && e.payload.role === "assistant");
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toMatchObject({ final: false, parts: [{ type: "text", text: "已经读到开篇" }] });
      expect(JSON.stringify(events)).not.toContain("private reasoning");
    });
  } finally {
    stream.push({ type: "done", reason: "stop", message: assistant([{ type: "text", text: "已经读到开篇，分析完成。" }]) });
    stream.end();
    await w.waitForIdle();
  }
  const events = (await store.readSnapshot(owner, sessionId)).events.filter(e => e.type === "message" && e.payload.role === "assistant");
  expect(new Set(events.map(e => e.payload.messageId)).size).toBe(1);
  expect(events.at(-1)!.payload).toMatchObject({ final: true, parts: [{ type: "text", text: "已经读到开篇，分析完成。" }] });
});

it("waits for the external job and resumes from its verified tool receipt without dispatching twice", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  let dispatched = 0;
  const h = host(context => JSON.stringify(context.messages).includes("真正的拆解报告")
    ? [{ type: "text", text: "真正的拆解报告已经完成。" }]
    : [{ type: "toolCall", id: "deconstruct-once", name: "deconstruct", arguments: { attachmentId: "a1" } }]);
  h.prepare = async lease => ({ systemPrompt: "Wait for the actual report", capabilities: [{ available: true,
    effect: "private_write", tool: { ...read(async () => generalTextResult({})).tool, name: "deconstruct", execute: async callId => {
    await store.recordExternalTask(lease, { stepKey: callId, externalId: "workflow-1", resourceId: "source-1", kind: "deconstruction", metadata: {} });
    dispatched++;
    return generalTextResult({ status: "waiting_external", sourceId: "source-1" });
  } } }] });
  const first = worker(h); await first.tick(); await first.waitForIdle();
  const paused = await store.readSnapshot(owner, sessionId);
  expect(paused.runs[0]?.status).toBe("waiting_external");
  expect(dispatched).toBe(1);
  expect(paused.events.some(event => event.type === "status" && event.payload.status === "succeeded")).toBe(false);
  await store.reconcileExternalTask(owner, runId, paused.runs[0]!.revision, "deconstruct-once", {
    state: "succeeded", summary: "真实报告就绪", receipt: generalTextResult({ status: "succeeded", report: "真正的拆解报告" }),
  });
  const restarted = worker(h); await restarted.tick(); await restarted.waitForIdle();
  expect((await store.readSnapshot(owner, sessionId)).runs[0]?.status).toBe("succeeded");
  expect(dispatched).toBe(1);
});

it("resolves the stored owner and finishes a queued request after creating a new worker", async () => {
  const { owner, sessionId } = await session();
  await store.submitMessage(owner, message(sessionId));
  const h = host(() => [{ type: "text", text: "你好，已收到。" }]);
  const asOwner = vi.fn(h.runAsOwner); h.runAsOwner = asOwner;
  const restarted = worker(h);
  await restarted.tick(); await restarted.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(asOwner).toHaveBeenCalledWith(owner, expect.any(Function));
  expect(snapshot.runs[0]?.status).toBe("succeeded");
  expect(snapshot.messages[0]?.state).toBe("applied");
  expect(snapshot.events.some(e => e.type === "message" && e.payload.role === "assistant")).toBe(true);
  expect(snapshot.runs[0]?.checkpoint.messages).toHaveLength(2);
});

it("applies a persisted follow-up at the next turn without losing its input or opening a second task", async () => {
  const { owner, sessionId } = await session();
  const initial = await store.submitMessage(owner, message(sessionId));
  const followup = message(sessionId, "重点分析反派动机");
  const execute = vi.fn(async () => {
    expect((await store.submitMessage(owner, followup)).runId).toBe(initial.runId);
    return generalTextResult({ text: "反派在盐塔寻找红色船灯。" });
  });
  let turn = 0;
  const w = worker(host(context => ++turn === 1 ? [toolCall] : [{ type: "text", text: JSON.stringify(context.messages.at(-1)?.content) }], [read(execute)]));
  await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs).toHaveLength(1);
  expect(snapshot.runs[0]?.status).toBe("succeeded");
  expect(snapshot.messages.map(m => m.state)).toEqual(["applied", "applied"]);
  expect(snapshot.events.filter(e => e.type === "input_applied" && e.payload.messageId === followup.messageId)).toHaveLength(1);
  expect(execute).toHaveBeenCalledOnce();
});

it("recovers a prepared tool from its checkpoint with the original call ID and pairs its real result", async () => {
  const { owner, sessionId } = await session();
  const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input);
  const old = (await store.claimRun(runId, "dead", 60_000))!;
  await store.saveRunCheckpoint(old, { messages: [
    { role: "user", content: "分析这份材料", timestamp: Date.now(), generalMessageId: input.messageId }, assistant([toolCall]),
  ] }, [input.messageId]);
  await store.prepareTool(old, { stepKey: toolCall.id, tool: toolCall.name, input: toolCall.arguments, sideEffect: false });
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const execute = vi.fn(async () => generalTextResult({ fact: "真实原文是雨桥七响" }));
  const w = worker(host(context => [{ type: "text", text: JSON.stringify(context.messages.at(-1)?.content) }], [read(execute)]));
  await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.status).toBe("succeeded");
  expect(execute).toHaveBeenCalledOnce();
  expect(JSON.stringify(snapshot.runs[0]?.checkpoint.messages)).toContain("雨桥七响");
  expect((await pool.query("SELECT slug AS id FROM agent_tool_call WHERE run_id=$1", [runId])).rowCount).toBe(1);
});

const signedCallId = "gemini_fn:" + "x".repeat(242) + "|fc_0123456789abcdef0123";

it.each(["not started", "succeeded", "failed"] as const)("recovers a signed provider call from its business checkpoint (%s)", async state => {
  expect(signedCallId).toHaveLength(276);
  const { owner, sessionId } = await session();
  const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input);
  const old = (await store.claimRun(runId, "previous-worker", 60_000))!;
  const request = { ...toolCall, id: signedCallId };
  const receipt = generalTextResult({ message: "供应方实际回执" });
  await store.saveRunCheckpoint(old, { messages: [
    { role: "user", content: "执行一次并核对", timestamp: 1, generalMessageId: input.messageId, generalRunId: runId }, assistant([request]),
  ] }, [input.messageId]);
  if (state !== "not started") {
    const saved = await store.prepareTool(old, { stepKey: request.id, tool: request.name, input: request.arguments, sideEffect: true });
    await store.startTool(old, saved.id);
    await store.finishTool(old, saved.id, { status: state, receipt });
  }
  await pool.query("UPDATE agent_run SET recovery_count=35537,lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const execute = vi.fn(async () => receipt);
  const answer = vi.fn((context: Context) => {
    expect(context.messages).toContainEqual(expect.objectContaining({ role: "assistant", content: [request] }));
    expect(context.messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: signedCallId,
      isError: state === "failed", details: receipt.details });
    return [{ type: "text" as const, text: "已核对回执" }];
  });
  const w = worker(host(answer, [{ ...read(execute), effect: "private_write" }]));
  await w.tick(); await w.waitForIdle();
  await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.status).toBe("succeeded");
  expect(execute).toHaveBeenCalledTimes(state === "not started" ? 1 : 0);
  expect(answer).toHaveBeenCalledOnce();
  const rows = await pool.query("SELECT slug,logical_step_key,status FROM agent_tool_call WHERE run_id=$1", [runId]);
  expect(rows.rows).toEqual([{ slug: expect.any(String), logical_step_key: GeneralAgentStore.toolStepKey(signedCallId),
    status: state === "failed" ? "failed" : "succeeded" }]);
  expect(await store.readToolReceipt(owner, sessionId, runId, signedCallId)).toMatchObject({ receipt });
  expect(snapshot.events.filter(event => event.type === "tool")).toHaveLength(2);
});

it("does not automatically repeat an external call whose success receipt was lost", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const old = (await store.claimRun(runId, "dead", 60_000))!;
  const call = await store.prepareTool(old, { stepKey: signedCallId, tool: "generate_image", input: { prompt: "moon" }, sideEffect: true });
  await store.startTool(old, call.id);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const resolve = vi.fn(host(() => []).resolve);
  const w = worker({ ...host(() => []), resolve });
  await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(owner, sessionId)).runs[0]?.status).toBe("interrupted");
  expect((await pool.query("SELECT status FROM agent_tool_call WHERE slug=$1", [call.id])).rows[0]?.status).toBe("unknown");
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.summary).toContain("执行中断");
  expect(snapshot.events.filter(event => event.type === "tool").at(-1)?.payload).toMatchObject({ status: "unknown", summary: expect.stringContaining("执行中断") });
  expect(resolve).not.toHaveBeenCalled();
});

it.each([false, true])("returns an existing-result notice to the agent without repeating its dispatch (recovery=%s)", async recovery => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input);
  const call = { ...toolCall, name: "tianwang_deconstruct_source" };
  if (recovery) {
    const old = (await store.claimRun(runId, "crashed-dispatch", 60000))!;
    await store.saveRunCheckpoint(old, { messages: [
      { role: "user", content: "重新拆书", timestamp: 1, generalMessageId: input.messageId }, assistant([call]),
    ] }, [input.messageId]);
    const prepared = await store.prepareTool(old, { stepKey: call.id, tool: call.name, input: call.arguments, sideEffect: true, replaySafe: true });
    await store.startTool(old, prepared.id);
    await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  }
  const execute = vi.fn(async () => { throw new GeneralAgentError("ALREADY_DECONSTRUCTED", "[ALREADY_DECONSTRUCTED] 已有成果 Bearer secret-token-12345"); });
  const answer = vi.fn((context: Context) => context.messages.some(message => message.role === "toolResult")
    ? [{ type: "text" as const, text: "已有拆解成果可用，原记录已保留。" }] : [call]); const h = host(answer);
  h.prepare = async lease => ({ systemPrompt: "拆书", capabilities: [{ ...read(execute), effect: "private_write", replaySafe: true,
    tool: { ...read(execute).tool, name: call.name, execute: async (step, args, signal) => {
      await store.recordExternalTask(lease, { stepKey: step, kind: "deconstruction", externalId: "not-dispatched", resourceId: "source", metadata: {} });
      return execute();
    } } }] });
  const w = worker(h); await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]).toMatchObject({ status: "succeeded" });
  expect(snapshot.runs[0]?.summary).not.toContain("secret-token");
  expect(snapshot.runs[0]?.checkpoint.externalTasks).toEqual([expect.objectContaining({ state: "failed" })]);
  const receipt = (await pool.query("SELECT status,receipt FROM agent_tool_call WHERE run_id=$1", [runId])).rows[0];
  expect(receipt).toMatchObject({ status: "failed", receipt: { details: { message: expect.stringContaining("[ALREADY_DECONSTRUCTED]") } } });
  expect(receipt.receipt.details.requiresUserAction).toBeUndefined();
  await store.recoverExpiredRuns(); await w.tick(); await w.waitForIdle();
  expect(execute).toHaveBeenCalledOnce(); expect(answer).toHaveBeenCalledTimes(recovery ? 1 : 2);
});

it.each([false, true])("exposes an uncertain external exception without replaying or discarding its accepted job (replaySafe=%s)", async replaySafe => {
  const { owner, sessionId } = await session(); const { runId } = await store.submitMessage(owner, message(sessionId));
  const execute = vi.fn(async () => { throw new Error("DISPATCH_RESPONSE_LOST"); });
  const h = host(() => [toolCall]);
  h.prepare = async lease => ({ systemPrompt: "外部任务", capabilities: [{ ...read(execute), effect: "private_write", replaySafe,
    tool: { ...read(execute).tool, execute: async step => {
      await store.recordExternalTask(lease, { stepKey: step, kind: "deconstruction", externalId: "accepted-job", resourceId: "source", metadata: {} });
      return execute();
    } } }] });
  const w = worker(h); await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]).toMatchObject({ status: "interrupted", summary: expect.stringContaining("DISPATCH_RESPONSE_LOST") });
  expect(snapshot.runs[0]?.checkpoint.externalTasks).toEqual([expect.objectContaining({ state: "pending", externalId: "accepted-job" })]);
  expect((await pool.query("SELECT status,receipt FROM agent_tool_call WHERE run_id=$1", [runId])).rows[0]).toMatchObject({ status: "unknown", receipt: { details: { message: "DISPATCH_RESPONSE_LOST" } } });
  await store.recoverExpiredRuns(); await w.tick(); await w.waitForIdle();
  expect(execute).toHaveBeenCalledOnce();
});

it("waits for a durable question, resumes only after a real answer and does not ask it again", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const h = host(context => JSON.stringify(context.messages.at(-1)?.content).includes("第二份")
    ? [{ type: "text", text: "已按第二份材料继续分析。" }]
    : [{ type: "toolCall", id: "question-once", name: "request_user_input", arguments: { question: "选择哪份材料？" } }]);
  h.prepare = async lease => ({ systemPrompt: "Ask only when needed", capabilities: [createGeneralQuestionTool((input, callId) => store.recordQuestion(lease, { ...input, callId }))] });
  const first = worker(h);
  await first.tick(); await first.waitForIdle();
  const paused = await store.readSnapshot(owner, sessionId);
  expect(paused.runs[0]?.status).toBe("waiting_user");
  const question = paused.events.find(event => event.type === "question")!;
  if (question.type !== "question") throw new Error("Question missing");
  await store.answerQuestion(owner, runId, question.payload.questionId, question.payload.revision, message(sessionId, "第二份"));
  const restarted = worker(h);
  await restarted.tick(); await restarted.waitForIdle();
  const final = await store.readSnapshot(owner, sessionId);
  expect(final.runs[0]?.status).toBe("succeeded");
  expect(final.events.filter(event => event.type === "question" && event.payload.state !== "answered")).toHaveLength(1);
  expect(final.events.some(event => event.type === "question" && event.payload.state === "answered")).toBe(true);
});

it("keeps a mixed question batch waiting without executing later tools, including after recovery", async () => {
  const { owner, sessionId } = await session();
  await store.submitMessage(owner, message(sessionId));
  let reads = 0;
  const h = host(() => [
    { type: "toolCall", id: "ask-mixed", name: "request_user_input", arguments: { question: "先选哪份？" } }, toolCall,
  ]);
  h.prepare = async lease => ({ systemPrompt: "Ask then wait", capabilities: [
    createGeneralQuestionTool((question, callId) => store.recordQuestion(lease, { ...question, callId })),
    read(async () => { reads++; return generalTextResult({ content: "must not run" }); }),
  ] });
  const w = worker(h); await w.tick(); await w.waitForIdle();
  expect(reads).toBe(0);
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.status).toBe("waiting_user");
  expect(snapshot.events.some(event => event.type === "status" && event.payload.status === "succeeded")).toBe(false);
});

it("persists deterministic business failure as failed while retaining its exact receipt", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const receipt = generalTextResult({ status: "failed", code: "REJECTED", message: "业务拒绝" });
  const h = host(context => context.messages.some(m => m.role === "toolResult") ? [{ type: "text", text: "读取失败，已有内容保留。" }] : [toolCall], [read(async () => receipt)]);
  const w = worker(h); await w.tick(); await w.waitForIdle();
  const calls = await pool.query("SELECT status,receipt FROM agent_tool_call WHERE run_id=$1", [runId]);
  expect(calls.rows[0]).toMatchObject({ status: "failed", receipt });
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.events.filter(event => event.type === "tool").at(-1)?.payload).toMatchObject({ status: "failed", label: "读取原文" });
});

it("does not finish a reasoning-only response as successful", async () => {
  const { owner, sessionId } = await session();
  await store.submitMessage(owner, message(sessionId));
  const w = worker(host(() => [{ type: "thinking", thinking: "private reasoning" }]));
  await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]).toMatchObject({ status: "failed", summary: expect.stringContaining("未生成可交付") });
  expect(JSON.stringify(snapshot.events)).not.toContain("private reasoning");
});

it("publishes a safe tool progress update without exposing raw partial content", async () => {
  const { owner, sessionId } = await session();
  await store.submitMessage(owner, message(sessionId));
  const h = host(context => context.messages.some(m => m.role === "toolResult") ? [{ type: "text", text: "已读取" }] : [toolCall], [
    read(async (_callId, _args, _signal, onUpdate) => {
      onUpdate?.(generalTextResult({ secret: "PRIVATE_PARTIAL_CONTENT" }));
      await new Promise(resolve => setTimeout(resolve, 300));
      onUpdate?.(generalTextResult({ secret: "PRIVATE_PARTIAL_CONTENT" }));
      return generalTextResult({ nextCursor: 10, content: "raw result" });
    }),
  ]);
  const w = worker(h); await w.tick(); await w.waitForIdle();
  const events = (await store.readSnapshot(owner, sessionId)).events;
  expect(events.some(event => event.type === "tool" && event.payload.status === "executing" && event.payload.summary?.includes("进度更新"))).toBe(true);
  const progress = events.flatMap(event => event.type === "tool" && event.payload.summary?.includes("进度更新") ? [event.payload.summary] : []);
  expect(new Set(progress).size).toBe(2);
  expect(JSON.stringify(events)).not.toContain("PRIVATE_PARTIAL_CONTENT");
});

it.each([false, true])("persists receipt-based tool display only for the interaction pilot (enabled=%s)", async enabled => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const artifact = { id: randomUUID(), revision: 1, kind: "report" as const, title: "阅读报告",
    storageRef: { text: "PRIVATE_ARTIFACT_BODY" }, sourceRefs: [], metadata: {} };
  const capability = read(async (_id, _args, _signal, onUpdate) => {
    onUpdate?.(generalTextResult({ text: "PRIVATE_PROGRESS" }));
    return generalTextResult({ attachmentId: "a1", revision: 3, content: "PRIVATE_RECEIPT_BODY",
      citations: [{ attachmentId: "a1", revision: 3, start: 100, end: 300, page: 2 }],
      truncated: true, nextCursor: 300,
      artifacts: [{ id: "invented-by-tool", revision: 1, kind: "report", title: "未保存" }] });
  });
  capability.artifacts = async () => [artifact];
  const h = host(context => context.messages.some(m => m.role === "toolResult")
    ? [{ type: "text", text: "已读取" }] : [toolCall], [capability]);
  const w = worker({ ...h, interactionEnabled: () => enabled }); await w.tick(); await w.waitForIdle();
  // Read through a fresh store to verify the public display survives replay.
  const snapshot = await new GeneralAgentStore(pool).readSnapshot(owner, sessionId);
  const events = snapshot.events.filter(event => event.type === "tool");
  expect(snapshot.runs[0]!.status).toBe("succeeded");
  expect(events[0]!.payload).toMatchObject({ label: enabled ? "读取材料" : "读取原文" });
  expect(events.at(-1)!.payload.summary).toBe(enabled
    ? "版本 3 · 返回 1 个引用分段 · 字符位置 100–300 · 页码 2 · 还有后续内容 · 下一字符位置 300 · 已保存 1 项产物"
    : "结果已保存");
  expect(snapshot.artifacts).toHaveLength(1);
  expect(JSON.stringify(snapshot.events)).not.toMatch(/PRIVATE_|invented-by-tool/);
  expect((await pool.query("SELECT receipt FROM agent_tool_call WHERE run_id=$1", [runId])).rows[0]!.receipt.details.content).toBe("PRIVATE_RECEIPT_BODY");
});

it("does not publish a successful tool display when its artifact transaction rolls back", async () => {
  const { owner, sessionId } = await session();
  await store.submitMessage(owner, message(sessionId));
  const capability = read(async () => generalTextResult({ attachmentId: "a1", revision: 1, truncated: false }));
  capability.artifacts = async () => [{ id: randomUUID(), revision: 1, kind: "report", title: "缺少内容",
    storageRef: {}, sourceRefs: [], metadata: {} }];
  const w = worker({ ...host(() => [toolCall], [capability]), interactionEnabled: () => true });
  await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.artifacts).toHaveLength(0);
  expect(snapshot.events.some(event => event.type === "tool" && event.payload.status === "succeeded")).toBe(false);
  expect(JSON.stringify(snapshot.events)).not.toContain("已保存 1 项产物");
});

it("aborts an executing read after cancellation and never publishes a completed answer", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  const capability = read(async (_id, _args, signal) => {
    started();
    await new Promise<void>((_resolve, reject) => {
      if (signal?.aborted) reject(new Error("aborted"));
      else signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    return generalTextResult({ text: "should not complete" });
  });
  const w = worker(host(() => [toolCall], [capability]));
  await w.tick(); await began;
  await store.requestCancel(owner, runId);
  await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.status).toBe("cancelled");
  expect(snapshot.events.some(event => event.type === "status" && event.payload.status === "succeeded")).toBe(false);
  expect((await pool.query("SELECT status FROM agent_tool_call WHERE run_id=$1", [runId])).rows[0]?.status).toBe("cancelled");
});

it("restores a question whose receipt was lost and waits without another model call", async () => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input);
  const old = (await store.claimRun(runId, "dead-question-worker", 60_000))!;
  const call = { type: "toolCall" as const, id: "question-recovery", name: "request_user_input", arguments: { question: "要分析哪本？" } };
  await store.saveRunCheckpoint(old, { messages: [
    { role: "user", content: "分析材料", timestamp: Date.now(), generalMessageId: input.messageId }, assistant([call]),
  ] }, [input.messageId]);
  const prepared = await store.prepareTool(old, { stepKey: call.id, tool: call.name, input: call.arguments, sideEffect: true, replaySafe: true });
  await store.startTool(old, prepared.id);
  const saved = await store.recordQuestion(old, { ...call.arguments, callId: call.id });
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const answer = vi.fn(() => [{ type: "text" as const, text: "用户回答后再分析" }]);
  const h = host(answer);
  h.prepare = async lease => ({ systemPrompt: "Ask only once", capabilities: [createGeneralQuestionTool((question, callId) => store.recordQuestion(lease, { ...question, callId }))] });
  const w = worker(h); await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.status).toBe("waiting_user");
  expect(answer).not.toHaveBeenCalled();
  expect(snapshot.events.filter(event => event.type === "question")).toHaveLength(1);
  expect((await pool.query("SELECT status FROM agent_tool_call WHERE slug=$1", [prepared.id])).rows[0]?.status).toBe("succeeded");
  await store.answerQuestion(owner, runId, saved.questionId, saved.revision, message(sessionId, "第二本"));
  await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(owner, sessionId)).runs[0]?.status).toBe("succeeded");
  expect(answer).toHaveBeenCalledOnce();
});

it("returns a preflight denial to the model without recording an uncertain external write", async () => {
  const { owner, sessionId } = await session();
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const execute = vi.fn(async () => generalTextResult({ status: "waiting_external" }));
  const capability = { ...read(execute), effect: "private_write" as const,
    preflight: async () => { throw new GeneralAgentError("ACTION_NOT_CONFIRMED", "请先确认创作意图"); } };
  let turn = 0;
  const w = worker(host(() => ++turn === 1 ? [toolCall] : [{ type: "text", text: "请先确认创作意图" }], [capability]));
  await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.status).toBe("succeeded");
  expect(execute).not.toHaveBeenCalled();
  expect((await pool.query("SELECT slug AS id FROM agent_tool_call WHERE run_id=$1", [runId])).rowCount).toBe(0);
  expect(JSON.stringify(snapshot.runs[0]?.checkpoint.messages)).toContain("ACTION_NOT_CONFIRMED");
});

it.each(["preflight", "policy", "validation"])("publishes a safe unexecuted %s failure only for the interaction pilot", async kind => {
  for (const enabled of [false, true]) {
    const { owner, sessionId } = await session();
    const { runId } = await store.submitMessage(owner, message(sessionId));
    const execute = vi.fn(async () => generalTextResult({ text: "must not run" }));
    const capability: GeneralCapability = { ...read(execute), effect: "private_write",
      ...(kind === "preflight" ? { preflight: async () => { throw new GeneralAgentError("FORBIDDEN_RESOURCE", "other-owner-private-detail"); } } : {}),
      ...(kind === "policy" ? { resources: async () => [{ id: "other-owner-private-id", accessible: false }] } : {}),
    };
    const call = { ...toolCall, arguments: kind === "validation" ? {} : { attachmentId: "other-owner-private-id" } };
    let turn = 0;
    const w = worker({ ...host(() => ++turn === 1 ? [call] : [{ type: "text", text: "无法读取" }], [capability]), interactionEnabled: () => enabled });
    await w.tick(); await w.waitForIdle();
    const snapshot = await store.readSnapshot(owner, sessionId);
    expect(snapshot.runs[0]?.status).toBe(kind === "validation" ? "succeeded" : "failed");
    expect(execute).not.toHaveBeenCalled();
    expect((await pool.query("SELECT slug FROM agent_tool_call WHERE run_id=$1", [runId])).rowCount).toBe(0);
    const tools = snapshot.events.filter(event => event.type === "tool");
    expect(tools).toHaveLength(enabled ? 1 : 0);
    if (enabled) expect(tools[0]).toMatchObject({ payload: { name: "read_attachment", status: "failed", summary: "执行前检查未通过，工具未执行" } });
    expect(JSON.stringify(tools)).not.toContain("other-owner-private");
    expect((snapshot.runs[0]!.checkpoint.messages as AgentMessage[]).some(m => m.role === "toolResult" && m.isError)).toBe(true);
    expect((await store.readSnapshot(owner, sessionId)).events).toEqual(snapshot.events);
  }
});

it("restores an unexecuted denial once without creating an execution receipt or retrying a side effect", async () => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input); const old = (await store.claimRun(runId, "denial-crash", 60000))!;
  await store.saveRunCheckpoint(old, { interactionVersion: 1, messages: [
    { role: "user", content: "读取", timestamp: 1, generalMessageId: input.messageId }, assistant([toolCall]),
  ] }, [input.messageId]);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const execute = vi.fn(async () => generalTextResult({ text: "must not run" }));
  const preflight = vi.fn(async () => { throw new GeneralAgentError("FORBIDDEN_RESOURCE", "private-path"); });
  const capability: GeneralCapability = { ...read(execute), effect: "private_write", preflight };
  const w = worker(host(() => [{ type: "text", text: "缺少读取权限" }], [capability]));
  await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.events.filter(event => event.type === "tool")).toHaveLength(1);
  expect((await pool.query("SELECT slug FROM agent_tool_call WHERE run_id=$1", [runId])).rowCount).toBe(0);
  expect(execute).not.toHaveBeenCalled(); expect(preflight).toHaveBeenCalledOnce();
  await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(owner, sessionId)).events).toEqual(snapshot.events);
  expect(preflight).toHaveBeenCalledOnce();
});

it("recovers a crash after asking without executing the missing later tool", async () => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input); const old = (await store.claimRun(runId, "crashed", 60000))!;
  const ask = { type: "toolCall" as const, id: "crash-question", name: "request_user_input", arguments: { question: "先选择资料" } };
  const question = await store.recordQuestion(old, { ...ask.arguments, callId: ask.id });
  await store.saveRunCheckpoint(old, { messages: [
    { role: "user", content: "分析", timestamp: 1, generalMessageId: input.messageId }, assistant([ask, toolCall]),
    { role: "toolResult", toolCallId: ask.id, toolName: ask.name, ...generalTextResult({ status: "waiting_user", ...question }), isError: false, timestamp: 2 },
  ] }, [input.messageId]);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const execute = vi.fn(async () => generalTextResult({ text: "must not execute" })); const answer = vi.fn(() => [{ type: "text" as const, text: "must not call model" }]);
  const w = worker(host(answer, [read(execute)])); await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.status).toBe("waiting_user"); expect(execute).not.toHaveBeenCalled(); expect(answer).not.toHaveBeenCalled();
  const messages = snapshot.runs[0]!.checkpoint.messages as { role: string; toolCallId?: string; isError?: boolean }[];
  expect(messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: toolCall.id, isError: true });
});

it("continues after an answered question already checkpointed before a crash", async () => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input); const old = (await store.claimRun(runId, "crashed-answer", 60000))!;
  const ask = { type: "toolCall" as const, id: "answered-question", name: "request_user_input", arguments: { question: "选哪份" } };
  await store.saveRunCheckpoint(old, { messages: [
    { role: "user", content: "分析", timestamp: 1, generalMessageId: input.messageId }, assistant([ask]),
    { role: "toolResult", toolCallId: ask.id, toolName: ask.name, ...generalTextResult({ status: "waiting_user" }), isError: false, timestamp: 2 },
    { role: "user", content: "第二份", timestamp: 3 },
  ] }, [input.messageId]);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const answer = vi.fn(() => [{ type: "text" as const, text: "继续分析第二份" }]);
  const w = worker(host(answer)); await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(owner, sessionId)).runs[0]?.status).toBe("succeeded"); expect(answer).toHaveBeenCalledOnce();
});

it("reuses a deterministic failed receipt after crash without repeating the tool", async () => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input); const old = (await store.claimRun(runId, "failed-receipt", 60000))!;
  await store.saveRunCheckpoint(old, { messages: [{ role: "user", content: "分析", timestamp: 1, generalMessageId: input.messageId }, assistant([toolCall])] }, [input.messageId]);
  const call = await store.prepareTool(old, { stepKey: toolCall.id, tool: toolCall.name, input: toolCall.arguments, sideEffect: false });
  await store.startTool(old, call.id); const receipt = generalTextResult({ status: "failed", message: "确定拒绝" });
  await store.finishTool(old, call.id, { status: "failed", receipt });
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const execute = vi.fn(async () => generalTextResult({}));
  const h = host(context => { expect(context.messages.at(-1)).toMatchObject({ role: "toolResult", isError: true }); return [{ type: "text", text: "已保留拒绝结果" }]; }, [read(execute)]);
  const w = worker(h); await w.tick(); await w.waitForIdle();
  expect(execute).not.toHaveBeenCalled(); expect((await store.readSnapshot(owner, sessionId)).runs[0]?.status).toBe("succeeded");
  expect((await pool.query("SELECT receipt FROM agent_tool_call WHERE slug=$1", [call.id])).rows[0]?.receipt).toEqual(receipt);
});

it("does not recover a reasoning-only final checkpoint as successful", async () => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input); const old = (await store.claimRun(runId, "empty-final", 60000))!;
  await store.saveRunCheckpoint(old, { messages: [{ role: "user", content: "分析", timestamp: 1, generalMessageId: input.messageId }, assistant([{ type: "thinking", thinking: "private" }])] }, [input.messageId]);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const answer = vi.fn(() => []); const w = worker(host(answer)); await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(owner, sessionId)).runs[0]).toMatchObject({ status: "failed", summary: expect.stringContaining("未生成可交付") });
  expect(answer).not.toHaveBeenCalled();
});

it.each([undefined, 0, 1])("keeps persisted interaction version %s stable despite host changes", async version => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input); const old = (await store.claimRun(runId, "version-worker", 60000))!;
  await store.saveRunCheckpoint(old, { ...(version !== undefined ? { interactionVersion: version } : {}), messages: [
    { role: "user", content: "分析", timestamp: 1, generalMessageId: input.messageId },
  ] }, [input.messageId]);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const enabled = vi.fn(() => version !== 1); const h = { ...host(() => [{ type: "text" as const, text: "done" }]), interactionEnabled: enabled };
  const w = worker(h); await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(owner, sessionId)).runs[0]!.checkpoint.interactionVersion).toBe(version ?? 0);
  expect(enabled).not.toHaveBeenCalled();
});

it("selects interaction once for a new run and commits summary with raw history before the same selected model sees projection", async () => {
  const { owner, sessionId } = await session(); const previousInput = message(sessionId, "只读，不发布");
  const previous = await store.submitMessage(owner, previousInput); const old = (await store.claimRun(previous.runId, "previous", 60000))!;
  const rawEvidence = "ORIGINAL_EVIDENCE ".repeat(4000);
  await store.saveRunCheckpoint(old, { messages: [
    { role: "user", content: "只读，不发布", timestamp: 1, generalMessageId: previousInput.messageId }, assistant([{ type: "text", text: rawEvidence }]),
  ] }, [previousInput.messageId]);
  await store.finishRun(old, { status: "succeeded", summary: "old done" });
  const next = await store.submitMessage(owner, message(sessionId, "继续核对"));
  const selected = { ...model, contextWindow: 8000 }; const order: string[] = []; const models: string[] = [];
  const save = store.saveRunCheckpoint.bind(store);
  const saveSpy = vi.spyOn(store, "saveRunCheckpoint").mockImplementation(async (...args) => {
    await save(...args); if (args[1].generalContext) order.push("commit");
  });
  const h = host(context => {
    if (context.systemPrompt?.includes("conversation context compiler")) {
      order.push("summary");
      expect(context.systemPrompt).toContain("still-effective user constraint");
      expect(JSON.stringify(context.messages)).toContain("只读，不发布");
      return [{ type: "text", text: "已核对来源S1。保留报告引用。仍生效约束：只读，不发布。" }];
    }
    order.push("model");
    expect(JSON.stringify(context.messages)).not.toContain(rawEvidence);
    expect(JSON.stringify(context.messages)).toContain("只读，不发布");
    return [{ type: "text", text: "继续核对完成" }];
  });
  h.resolve = async () => ({ projectRoot: tmpdir(), language: "zh", model: selected, pipeline: {} as never });
  h.prepare = async () => ({ systemPrompt: "fixed policy ".repeat(800), capabilities: [] });
  const stream = h.streamFn!; h.streamFn = (selectedModel, ...rest) => { models.push(selectedModel.id); return stream(selectedModel, ...rest); };
  const enabled = vi.fn(lease => lease.sessionId === sessionId);
  const w = worker({ ...h, interactionEnabled: enabled });
  try { await w.tick(); await w.waitForIdle(); } finally { saveSpy.mockRestore(); }
  const run = (await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === next.runId)!;
  expect(run.status, JSON.stringify(run)).toBe("succeeded"); expect(enabled).toHaveBeenCalledOnce(); expect(run.checkpoint.interactionVersion).toBe(1);
  expect(run.checkpoint.generalContext).toMatchObject({ version: 2, firstKept: 2, originalMessageCount: 3 });
  expect(JSON.stringify(run.checkpoint.messages)).toContain(rawEvidence);
  expect(models.length).toBeGreaterThan(2); expect(models.every(id => id === model.id)).toBe(true);
  expect(order.at(-2)).toBe("commit"); expect(order.at(-1)).toBe("model");
  expect(order.slice(0, -2).length).toBeGreaterThan(1); expect(order.slice(0, -2).every(item => item === "summary")).toBe(true);
});

it("continues the user run after optional summary generation fails, preserving raw checkpoint history", async () => {
  const { owner, sessionId } = await session(); const input = message(sessionId, "只读，不发布");
  const previous = await store.submitMessage(owner, input); const lease = (await store.claimRun(previous.runId, "previous", 60000))!;
  const rawEvidence = "OLD_EVIDENCE ".repeat(4000);
  await store.saveRunCheckpoint(lease, { interactionVersion: 1, messages: [
    { role: "user", content: "只读，不发布", timestamp: 1, generalMessageId: input.messageId }, assistant([{ type: "text", text: rawEvidence }]),
  ] }, [input.messageId]);
  await store.finishRun(lease, { status: "succeeded", summary: "old done" });
  const next = await store.submitMessage(owner, message(sessionId, "继续，只读，不发布"));
  let summaries = 0;
  const h = host(context => {
    if (context.systemPrompt?.includes("conversation context compiler")) { summaries++; throw new Error("summary provider unavailable"); }
    expect(JSON.stringify(context.messages)).not.toContain(rawEvidence);
    expect(JSON.stringify(context.messages)).toContain("继续，只读，不发布");
    return [{ type: "text", text: "已继续核对" }];
  });
  h.resolve = async () => ({ projectRoot: tmpdir(), language: "zh", model: { ...model, contextWindow: 8000 }, pipeline: {} as never });
  const w = worker({ ...h, interactionEnabled: () => true }); await w.tick(); await w.waitForIdle();
  const run = (await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === next.runId)!;
  expect(run.status, JSON.stringify(run)).toBe("succeeded");
  expect(summaries).toBeGreaterThan(0);
  expect(JSON.stringify(run.checkpoint.messages)).toContain(rawEvidence);
  expect(run.checkpoint.generalContext).toBeUndefined();
});

it("does not count a forged artifact reference as empty-final delivery", async () => {
  const { owner, sessionId } = await session(); await store.submitMessage(owner, message(sessionId));
  const h = host(context => context.messages.some(message => message.role === "toolResult") ? [] : [toolCall], [
    read(async () => generalTextResult({ status: "succeeded", artifacts: [{ id: "not-persisted", revision: 1, kind: "report", title: "fake" }] })),
  ]);
  const w = worker(h); await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(owner, sessionId)).runs[0]).toMatchObject({ status: "failed", summary: expect.stringContaining("未生成可交付") });
});

it.each([false, true])("accepts empty artifact delivery only when its persisted artifact belongs to this run (current=%s)", async current => {
  const { owner, sessionId } = await session();
  const artifact = { id: `artifact-${randomUUID()}`, revision: 1, kind: "report" as const, title: "report", sourceRefs: [], metadata: {}, storageRef: { key: "verified-fixture" } };
  if (!current) {
    const previousInput = message(sessionId);
    const previous = await store.submitMessage(owner, previousInput); const lease = (await store.claimRun(previous.runId, "artifact-owner", 60000))!;
    await store.saveRunCheckpoint(lease, {}, [previousInput.messageId]);
    await store.finishRun(lease, { status: "succeeded", summary: "previous", artifacts: [artifact] });
  }
  const { runId } = await store.submitMessage(owner, message(sessionId));
  const capability = { ...read(async () => generalTextResult({ status: "succeeded", artifacts: [{ id: artifact.id, revision: 1, kind: "report", title: "report" }] })),
    ...(current ? { artifacts: async () => [artifact] } : {}) };
  const h = host(context => context.messages.some(message => message.role === "toolResult") ? [] : [toolCall], [capability]);
  const w = worker(h); await w.tick(); await w.waitForIdle();
  const run = (await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === runId)!;
  expect(run.status).toBe(current ? "succeeded" : "failed");
});

it.each([false, true])("restores the last committed summary from JSONB without regeneration (new run=%s)", async newRun => {
  const { owner, sessionId } = await session(); const input = message(sessionId, "只读，不发布");
  const previous = await store.submitMessage(owner, input); const lease = (await store.claimRun(previous.runId, "summary-source", 60000))!;
  const original = "ORIGINAL_HISTORY ".repeat(1300);
  const messages: AgentMessage[] = [
    { role: "user", content: "只读，不发布", timestamp: 1, generalMessageId: input.messageId } as AgentMessage,
    assistant([{ type: "text", text: original }]), { role: "user", content: "继续", timestamp: 3 },
  ];
  const compact = createGeneralContextTransform({ summarize: async () => "已核对S1，不发布。", commit: async () => undefined });
  await compact.project(messages, { systemPrompt: "test", contextWindowTokens: 2000, reservedOutputTokens: 200 });
  const saved = compact.getState()!;
  await store.saveRunCheckpoint(lease, { interactionVersion: 1, generalContext: saved, messages }, [input.messageId]);
  let runId = previous.runId;
  if (newRun) {
    await store.finishRun(lease, { status: "succeeded", summary: "previous" });
    runId = (await store.submitMessage(owner, message(sessionId, "继续检查"))).runId;
  } else await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const answer = vi.fn((context: Context) => {
    expect(context.systemPrompt).not.toContain("conversation context compiler");
    expect(JSON.stringify(context.messages)).not.toContain(original);
    expect(JSON.stringify(context.messages)).toContain(saved.summary);
    return [{ type: "text" as const, text: "已继续检查" }];
  });
  const w = worker({ ...host(answer), interactionEnabled: () => newRun }); await w.tick(); await w.waitForIdle();
  const run = (await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === runId)!;
  expect(run.status).toBe("succeeded"); expect(answer).toHaveBeenCalledOnce();
  expect(run.checkpoint.generalContext).toEqual(saved); expect(JSON.stringify(run.checkpoint.messages)).toContain(original);
});

it("publishes a specific preserved-context failure when protected inputs exceed the selected window", async () => {
  const { owner, sessionId } = await session(); await store.submitMessage(owner, message(sessionId, "required ".repeat(4000)));
  const answer = vi.fn(() => [{ type: "text" as const, text: "should not run" }]); const h = host(answer);
  h.resolve = async () => ({ projectRoot: tmpdir(), language: "zh", model: { ...model, contextWindow: 2000 }, pipeline: {} as never });
  const w = worker({ ...h, interactionEnabled: () => true }); await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(owner, sessionId)).runs[0]).toMatchObject({ status: "failed", summary: expect.stringMatching(/protected|上下文/i) });
  expect(answer).not.toHaveBeenCalled();
});


it.each([false, true])("honours a durable pending question even when the final assistant says done (recovery=%s)", async recovery => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input);
  const output = assistant([{ type: "text", text: "已完成" }]);
  if (recovery) {
    const lease = (await store.claimRun(runId, "crashed", 60000))!;
    await store.recordQuestion(lease, { callId: "pending", question: "还需确认材料范围" });
    await store.saveRunCheckpoint(lease, { messages: [{ role: "user", content: "任务", timestamp: 1, generalMessageId: input.messageId }, output] }, [input.messageId]);
    await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  }
  const h = host(() => output.content);
  const prepare = h.prepare;
  h.prepare = async (lease, current) => {
    if (!recovery) await store.recordQuestion(lease, { callId: "pending", question: "还需确认材料范围" });
    return prepare(lease, current);
  };
  const w = worker(h); await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.status).toBe("waiting_user");
  expect(snapshot.events.some(event => event.type === "status" && event.payload.status === "succeeded")).toBe(false);
});

it("reconciles external waiting from the durable ledger when a response omits the waiting marker", async () => {
  const { owner, sessionId } = await session(); await store.submitMessage(owner, message(sessionId));
  const h = host(() => [{ type: "text", text: "不能作为外部任务完成证据" }]);
  h.prepare = async lease => {
    const call = await store.prepareTool(lease, { stepKey: "external-ledger", tool: "deconstruct", input: {}, sideEffect: true });
    if (call.status === "prepared") await store.startTool(lease, call.id);
    await store.recordExternalTask(lease, { stepKey: "external-ledger", externalId: "pending-real-result", resourceId: "source-1", kind: "deconstruction", metadata: {} });
    return { systemPrompt: "Wait for actual result", capabilities: [] };
  };
  const w = worker(h); await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]?.status).toBe("waiting_external");
  expect(snapshot.events.some(event => event.type === "status" && event.payload.status === "succeeded")).toBe(false);
});

it.each([false, true])("persists a definite ingestion failure and skips later tools without another model turn (interaction=%s)", async interactionEnabled => {
  const { owner, sessionId } = await session();
  await store.submitMessage(owner, message(sessionId));
  const laterCall = { ...toolCall, id: "later-read", name: "read_later" };
  const later = read(vi.fn(async () => generalTextResult({ text: "must not execute" })));
  later.tool = { ...later.tool, name: laterCall.name };
  const answer = vi.fn(() => [toolCall, laterCall]);
  const h = host(answer);
  h.interactionEnabled = () => interactionEnabled;
  const failure = "拆书中断于章节入库：文件名不符合存储限制。上传原件已保留，可继续拆书。";
  h.prepare = async lease => ({ systemPrompt: "Deconstruct", capabilities: [{ ...read(async callId => {
    await store.recordExternalTask(lease, { stepKey: callId, externalId: "failed-ingestion", resourceId: "same-source", kind: "deconstruction", metadata: {} });
    return generalTextResult({ status: "failed", requiresUserAction: true, stage: "ingestion", message: failure });
  }), effect: "private_write" }, later] });
  const w = worker(h); await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]).toMatchObject({ status: "failed", summary: failure });
  expect(snapshot.runs[0]?.checkpoint.externalTasks).toEqual([expect.objectContaining({ state: "failed", resourceId: "same-source" })]);
  expect(snapshot.events.filter(event => event.type === "tool").at(-1)?.payload).toMatchObject({ status: "failed", summary: failure });
  expect(answer).toHaveBeenCalledOnce();
  expect(later.tool.execute).not.toHaveBeenCalled();
  expect((snapshot.runs[0]?.checkpoint.messages as AgentMessage[]).at(-1)).toMatchObject({ role: "toolResult", toolCallId: "later-read", isError: true });
});

it.each([false, true])("recovers an actionable failure without running later tools or losing its summary (skippedCheckpointed=%s)", async skippedCheckpointed => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input);
  const old = (await store.claimRun(runId, "failed-batch", 60000))!;
  const failedCall = { ...toolCall, id: "failed-first" };
  const failure = "入库失败，原件和已完成章节保留";
  const failed = { role: "toolResult" as const, toolCallId: failedCall.id, toolName: failedCall.name,
    ...generalTextResult({ status: "failed", requiresUserAction: true, message: failure }), isError: true, timestamp: 2 };
  const skipped = { role: "toolResult" as const, toolCallId: toolCall.id, toolName: toolCall.name,
    ...generalTextResult({ status: "failed", message: "TOOL_SKIPPED" }), isError: true, timestamp: 3 };
  await store.saveRunCheckpoint(old, { messages: [
    { role: "user", content: "分析", timestamp: 1, generalMessageId: input.messageId }, assistant([failedCall, toolCall]), failed,
    ...(skippedCheckpointed ? [skipped] : []),
  ] }, [input.messageId]);
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  const execute = vi.fn(async () => generalTextResult({ text: "must not execute" }));
  const answer = vi.fn(() => [{ type: "text" as const, text: "must not ask model" }]);
  const w = worker(host(answer, [read(execute)])); await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(owner, sessionId);
  expect(snapshot.runs[0]).toMatchObject({ status: "failed", summary: failure });
  expect(execute).not.toHaveBeenCalled(); expect(answer).not.toHaveBeenCalled();
  expect((snapshot.runs[0]?.checkpoint.messages as AgentMessage[]).at(-1)).toMatchObject({ role: "toolResult", toolCallId: toolCall.id, isError: true });
});

it("renews the execution lease while recovering a slow checkpointed tool before model startup", async () => {
  const { owner, sessionId } = await session(); const input = message(sessionId);
  const { runId } = await store.submitMessage(owner, input);
  const old = (await store.claimRun(runId, "dead-slow-worker", 60_000))!;
  await store.saveRunCheckpoint(old, { messages: [
    { role: "user", content: "分析材料", timestamp: Date.now(), generalMessageId: input.messageId }, assistant([toolCall]),
  ] }, [input.messageId]);
  await store.prepareTool(old, { stepKey: toolCall.id, tool: toolCall.name, input: toolCall.arguments, sideEffect: false });
  await pool.query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [runId]);
  let release!: () => void, began!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { began = resolve; });
  const renew = vi.spyOn(store, "renewLease");
  const w = worker(host(() => [{ type: "text", text: "已恢复" }], [read(async () => { began(); await blocked; return generalTextResult({ text: "已读取" }); })]));
  await w.tick(); await started;
  const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now + 11_000);
  try { await vi.waitFor(() => expect(renew).toHaveBeenCalled(), { timeout: 2000 }); }
  finally { clock.mockRestore(); release(); await w.waitForIdle(); renew.mockRestore(); }
  expect((await store.readSnapshot(owner, sessionId)).runs[0]?.status).toBe("succeeded");
});

it.each([true, false])("keeps explicit thinking=%s for preparation, original tools and model calls and acknowledges only durable receipts", async thinking => {
  const { requestThinkingOverride } = await import("@skoob/core");
  const { owner, sessionId } = await session();
  const input = { ...message(sessionId), thinking, binding: { kind: "book" as const, id: "existing-book" } };
  const { runId } = await store.submitMessage(owner, input);
  const phases: string[] = [];
  const readTool = read(async () => { expect(requestThinkingOverride()).toBe(thinking); phases.push("tool"); return generalTextResult({ text: "原母本记录" }); });
  const base = host(context => { expect(requestThinkingOverride()).toBe(thinking); phases.push("model");
    return context.messages.some(message => message.role === "toolResult") ? [{ type: "text", text: "原任务完成" }] : [toolCall]; }, [readTool]);
  const prepare = base.prepare;
  const ack = vi.fn(async receipt => {
    const lease = (await pool.query("SELECT checkpoint FROM agent_run WHERE slug=$1", [runId])).rows[0];
    expect(lease.checkpoint.messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolCallId: receipt.toolCallId }));
    phases.push("receipt committed");
  });
  const w = worker({ ...base, prepare: async (lease, input, context) => {
    expect(requestThinkingOverride()).toBe(thinking); expect(context?.resolved.model).toBe(model); phases.push("prepare");
    return { ...await prepare(lease, input, context), onToolResultPersisted: ack };
  } });
  await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === runId)?.status).toBe("succeeded");
  expect(ack).toHaveBeenCalledOnce(); expect(phases.indexOf("receipt committed")).toBeGreaterThan(phases.indexOf("tool"));
  expect(requestThinkingOverride()).toBeUndefined();
});

it("executes a trusted domain command through the same durable tool ledger without an assistant model", async () => {
  const own = await session();
  const input = message(own.sessionId, "继续角色互动");
  const receipt = await store.submitMessage(own.owner, input);
  const execute = vi.fn(async () => generalTextResult({ status: "succeeded", message: "角色已经回应" }));
  const stream = vi.fn();
  const capability = { ...read(execute), effect: "private_write" as const, replaySafe: false,
    tool: { ...read(execute).tool, name: "theater_action", parameters: { type: "object", properties: {} } as never } };
  const base = host(() => { throw new Error("Domain commands must not ask the assistant model"); });
  const w = worker({ ...base, streamFn: stream, prepare: async () => ({ systemPrompt: "", capabilities: [capability],
    directTool: { name: "theater_action", args: {} } }) });
  await w.tick(); await w.waitForIdle();
  expect(stream).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(1);
  expect((await store.readSnapshot(own.owner, own.sessionId)).runs.find(run => run.id === receipt.runId)?.status).toBe("succeeded");
  const calls = await pool.query("SELECT logical_step_key,status,receipt FROM agent_tool_call WHERE run_id=$1", [receipt.runId]);
  expect(calls.rows).toMatchObject([{ logical_step_key: `domain:${input.messageId}`, status: "succeeded", receipt: { details: { message: "角色已经回应" } } }]);
});

it("preserves the original book tool-error continuation without imposing General's deterministic failure budget", async () => {
  const own = await session(), input = message(own.sessionId);
  const submitted = await store.submitMessage(own.owner, input);
  let calls = 0;
  const capability = { ...read(async () => { calls++; throw new GeneralAgentError("ORIGINAL_TOOL_ERROR", "原工具明确失败", 400); }), effect: "private_write" as const };
  const base = host(context => {
    const failures = context.messages.filter(message => message.role === "toolResult").length;
    return failures < 2 ? [{ ...toolCall, id: `original-book-step-${failures}` }] : [{ type: "text", text: "保留原错误并继续讨论" }];
  });
  const w = worker({ ...base, prepare: async () => ({ systemPrompt: "Original book strategy", capabilities: [capability], domain: { maxTurns: 5 } }) });
  await w.tick(); await w.waitForIdle();
  expect(calls).toBe(2);
  expect((await store.readSnapshot(own.owner, own.sessionId)).runs.find(run => run.id === submitted.runId)?.status).toBe("succeeded");
  expect((await pool.query("SELECT status,receipt FROM agent_tool_call WHERE run_id=$1", [submitted.runId])).rows).toMatchObject([
    { status: "failed", receipt: { details: { status: "failed" } } }, { status: "failed", receipt: { details: { status: "failed" } } },
  ]);
});

it("does not inherit another caller's thinking override when this durable input chose the platform default", async () => {
  const { withRequestThinkingOverride, requestThinkingOverride } = await import("@skoob/core");
  const own = await session();
  const submitted = await store.submitMessage(own.owner, message(own.sessionId));
  const base = host(() => { expect(requestThinkingOverride()).toBeUndefined(); return [{ type: "text", text: "按本次持久选择执行" }]; });
  const resolve = base.resolve;
  const w = worker({ ...base, resolve: async (...args) => { expect(requestThinkingOverride()).toBeUndefined(); return resolve(...args); } });
  await withRequestThinkingOverride(true, async () => { await w.tick(); await w.waitForIdle(); });
  expect((await store.readSnapshot(own.owner, own.sessionId)).runs.find(run => run.id === submitted.runId)?.status).toBe("succeeded");
});

it("finds work after twenty queued runs whose session is occupied", async () => {
  const a = await session(), b = await session();
  const queued = [];
  for (let n = 0; n < 22; n++) queued.push(await store.submitMessage(a.owner, message(a.sessionId)));
  await store.claimRun(queued[0]!.runId, "occupied", 60000);
  const target = await store.submitMessage(b.owner, message(b.sessionId));
  const w = worker(host(() => [{ type: "text", text: "B completed" }]));
  await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(b.owner, b.sessionId)).runs[0]?.status).toBe("succeeded");
  expect((await store.listRunnableRuns())).not.toContain(target.runId);
});

it("resumes a transient native model failure on the same run without repeating a completed tool", async () => {
  const own = await session();
  const submitted = await store.submitMessage(own.owner, message(own.sessionId));
  const execute = vi.fn(async () => generalTextResult({ status: "succeeded", message: "saved evidence" }));
  let outage = true;
  const base = host(context => context.messages.some(m => m.role === "toolResult")
    ? [{ type: "text", text: "Recovered answer" }] : [toolCall], [read(execute)]);
  const normal = base.streamFn!;
  base.streamFn = (model, context, options) => {
    if (!outage || !context.messages.some(m => m.role === "toolResult")) return normal(model, context, options);
    const failed = { ...assistant([]), stopReason: "error" as const, errorMessage: "503 service unavailable" };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => { stream.push({ type: "error", reason: "error", error: failed }); stream.end(); });
    return stream;
  };
  const w = worker(base);
  await w.tick(); await w.waitForIdle();
  const before = (await store.readSnapshot(own.owner, own.sessionId)).runs[0]!;
  expect(before.status).toBe("queued"); expect(before.checkpoint.retry).toMatchObject({ attempt: 1 });
  expect(await store.claimRun(submitted.runId, "too-early", 60000)).toBeNull();
  outage = false;
  await pool.query("UPDATE agent_run SET available_at=now() WHERE slug=$1", [submitted.runId]);
  await w.tick(); await w.waitForIdle();
  const after = await store.readSnapshot(own.owner, own.sessionId);
  expect(after.runs[0]?.status).toBe("succeeded"); expect(execute).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(after.events)).toContain("Recovered answer");
});

it("retries a known read-only direct command failure using its original call identity", async () => {
  const own = await session(), input = message(own.sessionId);
  const submitted = await store.submitMessage(own.owner, input);
  const execute = vi.fn().mockRejectedValueOnce(new Error("503 service unavailable"))
    .mockResolvedValue(generalTextResult({ status: "succeeded", message: "read recovered" }));
  const capability = read(execute);
  const w = worker({ ...host(() => { throw new Error("No model for direct command"); }),
    prepare: async () => ({ systemPrompt: "", capabilities: [capability], directTool: { name: capability.tool.name, args: { attachmentId: "a1" } } }) });
  await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(own.owner, own.sessionId)).runs[0]?.status).toBe("queued");
  await pool.query("UPDATE agent_run SET available_at=now() WHERE slug=$1", [submitted.runId]);
  await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(own.owner, own.sessionId)).runs[0]?.status).toBe("succeeded");
  expect(execute).toHaveBeenCalledTimes(2);
  const calls = await pool.query("SELECT logical_step_key,status FROM agent_tool_call WHERE run_id=$1", [submitted.runId]);
  expect(calls.rows).toEqual([{ logical_step_key: `domain:${input.messageId}`, status: "succeeded" }]);
});

it("allows cancelling a deferred task and does not retry a credential error", async () => {
  const own = await session();
  const submitted = await store.submitMessage(own.owner, message(own.sessionId));
  const base = host(() => []);
  const w = worker({ ...base, resolve: async () => { throw new Error("503 service unavailable"); } });
  await w.tick(); await w.waitForIdle();
  expect(await store.requestCancel(own.owner, submitted.runId)).toBe("cancelled");
  const second = await session(); await store.submitMessage(second.owner, message(second.sessionId));
  const unauthorized = worker({ ...base, resolve: async () => { throw new Error("401 invalid API key"); } });
  await unauthorized.tick(); await unauthorized.waitForIdle();
  expect((await store.readSnapshot(second.owner, second.sessionId)).runs[0]?.status).toBe("failed");
});

it("stops retrying a persistent rate limit and fails the run with the upstream error", async () => {
  const own = await session();
  const submitted = await store.submitMessage(own.owner, message(own.sessionId));
  const resolve = vi.fn(async () => { throw new Error("429: All available accounts are currently rate-limited"); });
  const w = worker({ ...host(() => []), resolve });
  for (let n = 0; n <= GENERAL_RUN_MAX_RETRIES; n++) {
    await pool.query("UPDATE agent_run SET available_at=now() WHERE slug=$1", [submitted.runId]);
    await w.tick(); await w.waitForIdle();
  }
  const run = (await store.readSnapshot(own.owner, own.sessionId)).runs[0]!;
  expect(run.status).toBe("failed"); expect(run.summary).toContain("429");
  expect(resolve).toHaveBeenCalledTimes(GENERAL_RUN_MAX_RETRIES + 1);
  await pool.query("UPDATE agent_run SET available_at=now() WHERE slug=$1", [submitted.runId]);
  await w.tick(); await w.waitForIdle();
  expect(resolve).toHaveBeenCalledTimes(GENERAL_RUN_MAX_RETRIES + 1);
});

it.each([
  '429 {"code":"USAGE_LIMIT_EXCEEDED","message":"套餐额度已用完。"}',
  "403 GROUP_DISABLED",
  "500 Internal Server Error",
])("fails a definite or unrecognised error at once without scheduling a retry: %s", async (error) => {
  const own = await session();
  const submitted = await store.submitMessage(own.owner, message(own.sessionId));
  const resolve = vi.fn(async () => { throw new Error(error); });
  const w = worker({ ...host(() => []), resolve });
  await w.tick(); await w.waitForIdle();
  const run = (await store.readSnapshot(own.owner, own.sessionId)).runs[0]!;
  expect(run.status).toBe("failed"); expect(run.checkpoint.retry).toBeUndefined();
  await pool.query("UPDATE agent_run SET available_at=now() WHERE slug=$1", [submitted.runId]);
  await w.tick(); await w.waitForIdle();
  expect(resolve).toHaveBeenCalledTimes(1);
});


it("lets Pi correct a real proposal error and delivers normalized candidates through the durable API", async () => {
  const own = await session(), input = message(own.sessionId, "融合母本，先给我可修改的意图卡");
  const submitted = await store.submitMessage(own.owner, input);
  const service = new GeneralAgentService(pool, tmpdir(), {
    resolve: async () => ({ projectRoot: tmpdir(), language: "zh", model, pipeline: {} as never }),
    bookSessionConfig: async lease => ({ projectRoot: tmpdir(), language: "zh", model, pipeline: {} as never,
      sessionId: lease.sessionId, sessionKind: "chat", bookId: null }),
  });
  const candidates = ["大道诡异行", "独行诡途", "诡仙问长生"];
  let corrections = 0;
  const base = host(context => {
    // The real book adapter serializes OpenAI tool results into user context.
    const contextText = JSON.stringify(context.messages);
    if (!contextText.includes("[Tool results]")) return [{ type: "toolCall", id: "missing-title", name: "propose_action", arguments: {
      action: "create_book", instruction: "融合方案", createBook: { templateIds: ["mixed-policy"] },
    } }];
    if (!contextText.includes("corrected-title")) {
      expect(contextText).toContain("createBook.title");
      corrections++;
      return [{ type: "toolCall", id: "corrected-title", name: "propose_action", arguments: {
        action: "create_book", instruction: "融合方案，等待作者确认", createBook: { titleCandidates: candidates, templateIds: ["mixed-policy"] },
      } }];
    }
    return [{ type: "text", text: "意图卡已生成，请选择书名。" }];
  });
  const w = worker({ ...base, prepare: async (lease, value, context) => {
    const prepared = await service.prepare(lease, value, context);
    return { ...prepared, domain: { ...prepared.domain!, streamFn: base.streamFn! } };
  } });
  await w.tick(); await w.waitForIdle();
  const snapshot = await store.readSnapshot(own.owner, own.sessionId);
  expect(snapshot.runs.find(run => run.id === submitted.runId)?.status, snapshot.runs.find(run => run.id === submitted.runId)?.summary).toBe("succeeded");
  expect(corrections).toBe(1);
  const calls = await pool.query("SELECT status,side_effect,receipt FROM agent_tool_call WHERE run_id=$1 ORDER BY id", [submitted.runId]);
  expect(calls.rows).toMatchObject([
    { status: "failed", side_effect: false, receipt: { isError: true } },
    { status: "succeeded", side_effect: false, receipt: { details: { actionPayload: { createBook: { title: candidates[0], titleCandidates: candidates } } } } },
  ]);
  const { recoverCanonicalLegacyJob } = await import("./legacy-session.js");
  const recovered = await recoverCanonicalLegacyJob(store, own.owner, { kind: "general-agent", sessionId: own.sessionId, runId: submitted.runId, messageId: input.messageId });
  expect(recovered.httpStatus).toBe(200);
  expect(recovered.response?.details.toolExecutions.at(-1)?.details).toMatchObject({ actionPayload: { createBook: { titleCandidates: candidates } } });
  await service.stop();
});

it("lets a user retry the same failed proposal message without replaying an uncertain write receipt", async () => {
  const own = await session(), input = message(own.sessionId, "重新生成意图卡");
  const first = await store.submitMessage(own.owner, input);
  const lease = (await store.claimRun(first.runId, "old-proposal", 60000))!;
  const args = { action: "create_book", instruction: "融合方案", createBook: { titleCandidates: ["大道诡异行", "独行诡途", "诡仙问长生"] } };
  const call = await store.prepareTool(lease, { stepKey: "old-missing-title", tool: "propose_action", input: args, sideEffect: true });
  await store.startTool(lease, call.id);
  await store.saveRunCheckpoint(lease, { messages: [
    { role: "user", content: "重新生成意图卡", timestamp: Date.now(), generalMessageId: input.messageId },
    assistant([{ type: "toolCall", id: "old-missing-title", name: "propose_action", arguments: args }]),
  ] }, [input.messageId]);
  await store.finishTool(lease, call.id, { status: "unknown", receipt: generalTextResult({ status: "unknown", message: "propose_action is missing createBook.title" }) });
  const retried = await store.submitMessage(own.owner, input);
  expect(retried.runId).not.toBe(first.runId);
  const { createProposeActionTool } = await import("../../../../core/src/agent/agent-tools.js");
  const capability: GeneralCapability = { available: true, effect: "read", tool: createProposeActionTool("zh") };
  const base = host(context => context.messages.some(m => m.role === "toolResult" && m.toolName === "propose_action" && !m.isError)
    ? [{ type: "text", text: "意图卡待确认" }] : [{ type: "toolCall", id: "retry-proposal", name: "propose_action", arguments: args }], [capability]);
  const w = worker(base);
  await w.tick(); await w.waitForIdle();
  expect((await store.readSnapshot(own.owner, own.sessionId)).runs.find(run => run.id === retried.runId)?.status).toBe("succeeded");
  expect((await pool.query("SELECT status FROM agent_tool_call WHERE slug=$1", [call.id])).rows[0].status).toBe("unknown");
});
