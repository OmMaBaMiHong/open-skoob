import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Type, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools,
  type Api, type Model, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentEvent, StreamFn } from "@earendil-works/pi-agent-core";
import { runGeneralAgentSession } from "../agent/general/runtime.js";
import { PostgresDurableStorage } from "../agent/runtime/durable-storage.js";
import { SkoobRuntimeDoc } from "../agent/runtime/durable-agent.js";
import { ROOT_CONVERSATION_ID, createSession, defineDoc, defineExtension, defineTask } from "@earendil-works/pi-durable";
import type { Agent } from "@earendil-works/pi-agent-core";

const pool = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL });
afterAll(() => pool.end());
const context = BACKGROUND_CONTEXT;
const model: Model<Api> = { id: "durable-test", provider: "fixture", name: "Fixture", api: "openai-completions",
  baseUrl: "http://unused.invalid", input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function fixture(answer: (n: number) => Pick<AssistantMessage, "content" | "stopReason">) {
  const requests: Parameters<StreamFn>[1][] = [];
  const stream: StreamFn = (_model, transcript) => {
    requests.push(structuredClone(transcript));
    const message: AssistantMessage = { role: "assistant", api: model.api, model: model.id, provider: model.provider,
      timestamp: Date.now(), usage, ...answer(requests.length) };
    const result = createAssistantMessageEventStream();
    queueMicrotask(() => { result.push({ type: "start", partial: message });
      result.push({ type: "done", reason: message.stopReason as "stop" | "toolUse" | "length", message }); result.end(message); });
    return result;
  };
  return { requests, stream };
}
const text = (value: string, stopReason: "stop" | "length" = "stop") => ({ content: [{ type: "text" as const, text: value }], stopReason });
function setup(streamFn: StreamFn) {
  const scope = `runtime:${randomUUID()}`;
  return { scope, config: { actorId: "owner", sessionId: scope, model, streamFn, history: [],
    input: { role: "user" as const, content: "核对资料后交付", timestamp: 1 }, authorizedEffects: async () => ["read" as const],
    prepareTurn: async () => ({ systemPrompt: "保留已确认章节", capabilities: [] }),
    durable: { runId: "run-one", openStorage: () => PostgresDurableStorage.open(pool, scope), references: { ownerId: "owner" } },
  } };
}

it("accepts a new retry scope without inheriting an exhausted legacy tool transcript", async () => {
  const f = fixture(n => n === 1 ? { stopReason: "toolUse", content: [{ type: "toolCall", id: "new-call", name: "read_source", arguments: {} }] } : text("恢复成功"));
  const { config } = setup(f.stream);
  const history: import("@earendil-works/pi-agent-core").AgentMessage[] = [{ role: "user", content: "旧任务", timestamp: 1 }];
  for (let n = 0; n < 5; n++) {
    history.push({ role: "assistant", api: model.api, model: model.id, provider: model.provider, usage, timestamp: n + 2,
      stopReason: "toolUse", content: [{ type: "toolCall", id: `old-${n}`, name: "read_source", arguments: {} }] },
    { role: "toolResult", toolName: "read_source", toolCallId: `old-${n}`, content: [{ type: "text", text: "资料不存在" }], isError: true, timestamp: n + 2 });
  }
  const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "已找到资料" }], details: {} }));
  const result = await runGeneralAgentSession({ ...config, input: undefined, history,
    durable: { ...config.durable, runId: "manual-retry", resumeAttempt: 2 },
    prepareTurn: async () => ({ systemPrompt: "恢复原任务", capabilities: [{ available: true, effect: "read",
      tool: { name: "read_source", label: "Read", description: "Read", parameters: Type.Object({}), execute } }] }),
  });
  expect(execute).toHaveBeenCalledOnce();
  expect(result.responseText).toContain("恢复成功");
});

it("uses native generation/tool tasks, corrects ordinary tool errors and merges length continuation", async () => {
  const f = fixture(n => n <= 2 ? { stopReason: "toolUse", content: [{ type: "toolCall", id: `read-${n}`, name: "read_source", arguments: { id: `${n}` } }] }
    : text(n === 3 ? "已核对前半。" : "这是后半。", n === 3 ? "length" : "stop"));
  const { scope, config } = setup(f.stream);
  const execute = vi.fn().mockRejectedValueOnce(new Error("资料缺失，请改用其他来源"))
    .mockResolvedValue({ content: [{ type: "text", text: "真实资料" }], details: { status: "succeeded" } });
  const result = await runGeneralAgentSession({ ...config, prepareTurn: async () => ({ systemPrompt: "保留已确认章节", capabilities: [{
    available: true, effect: "read", tool: { name: "read_source", label: "Read", description: "Read source", parameters: Type.Object({ id: Type.String() }), execute },
  }] }) });
  expect(result.responseText).toBe("已核对前半。这是后半。");
  expect(result.errorMessage).toBeUndefined(); expect(execute).toHaveBeenCalledTimes(2);
  expect(f.requests).toHaveLength(4);
  expect(getCurrentSystemPrompt(f.requests[0]!.messages)).toContain("保留已确认章节");
  expect(getCurrentTools(f.requests[0]!.messages).map(t => t.name)).toEqual(["read_source"]);
  const storage = await PostgresDurableStorage.open(pool, scope);
  const tasks = await storage.scanTasks({}, 100, undefined, context);
  expect(tasks.items.filter(t => t.kind === "pi.tool")).toHaveLength(2);
  expect(tasks.items.filter(t => t.kind === "pi.generation")).toHaveLength(4);
  const doc = await storage.findDocument({ kind: SkoobRuntimeDoc.definition.kind, scope: { kind: "conversation", conversationId: ROOT_CONVERSATION_ID } }, "current", context);
  expect(doc).toBeDefined();
  await storage.close(context);
});

it("keeps explicit resends separate while preserving native history and avoiding historical UI replay", async () => {
  const f = fixture(n => text(`答复${n}`)); const { scope, config } = setup(f.stream);
  const first = await runGeneralAgentSession(config);
  const events: AgentEvent[] = [];
  const second = await runGeneralAgentSession({ ...config, history: first.messages, durable: { ...config.durable, runId: "run-two" },
    onEvent: event => { events.push(event); } });
  expect(f.requests).toHaveLength(2); expect(second.responseText).toBe("答复2");
  expect(events.filter(e => e.type === "message_end" && e.message.role === "assistant")).toHaveLength(1);
  const storage = await PostgresDurableStorage.open(pool, scope);
  expect((await storage.scanSubmissions({}, 100, undefined, context)).items).toHaveLength(2);
  await storage.close(context);
});

it("recovers an already completed native run without calling the model again", async () => {
  const f = fixture(() => text("已完成")); const { config } = setup(f.stream);
  const first = await runGeneralAgentSession(config);
  const persisted = await pool.query("SELECT $1::jsonb AS messages", [JSON.stringify(first.messages)]);
  const recovered = await runGeneralAgentSession({ ...config, input: undefined, history: persisted.rows[0].messages });
  expect(recovered.responseText).toBe("已完成"); expect(f.requests).toHaveLength(1);
});

it("keeps the business tool's complete output beyond Pi's default byte and line limits", async () => {
  const body = `${"source detail ".repeat(6)}\n`.repeat(2500);
  const f = fixture(n => n === 1 ? { stopReason: "toolUse", content: [{ type: "toolCall", id: "large-read", name: "read_source", arguments: {} }] } : text("完整材料已读取"));
  const { config } = setup(f.stream);
  await runGeneralAgentSession({ ...config, prepareTurn: async () => ({ systemPrompt: "Read the supplied source", capabilities: [{
    available: true, effect: "read", tool: { name: "read_source", label: "Read", description: "Read source", parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: body }], details: {} }) },
  }] }) });
  const result = f.requests[1]!.messages.find(message => message.role === "toolResult");
  expect(result?.role === "toolResult" && result.content).toEqual([{ type: "text", text: body }]);
});

it("resumes native generation after host shutdown without rerunning a completed tool", async () => {
  const outer = new AbortController();
  let reached!: () => void;
  const secondRequest = new Promise<void>(resolve => { reached = resolve; });
  let calls = 0;
  const f = fixture(() => ++calls === 1 ? { stopReason: "toolUse", content: [{ type: "toolCall", id: "saved-read", name: "read_source", arguments: {} }] } : text("恢复后交付"));
  const stream: StreamFn = (model, transcript, options) => {
    if (calls !== 1) return f.stream(model, transcript, options);
    calls++;
    const waiting = createAssistantMessageEventStream(); reached();
    options?.signal?.addEventListener("abort", () => {
      const message: AssistantMessage = { role: "assistant", content: [], usage, api: model.api, provider: model.provider, model: model.id,
        stopReason: "aborted", timestamp: Date.now() };
      waiting.push({ type: "error", reason: "aborted", error: message }); waiting.end(message);
    }, { once: true });
    return waiting;
  };
  const { config } = setup(stream);
  const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "只执行一次的真实证据" }], details: { status: "succeeded" } }));
  const prepareTurn = async () => ({ systemPrompt: "保留证据", capabilities: [{ available: true, effect: "read" as const,
    tool: { name: "read_source", label: "Read", description: "Read", replay: "safe" as const, parameters: Type.Object({}), execute } }] });
  let agent!: Agent;
  const first = runGeneralAgentSession({ ...config, signal: outer.signal, durable: { ...config.durable, signal: outer.signal },
    prepareTurn, onReady: ready => { agent = ready; } }).catch(error => error);
  await secondRequest;
  outer.abort("worker_shutdown"); await first;
  const selected = { ...model, provider: "new-fixture", id: "new-selected-model" };
  const recoveredStream: StreamFn = (actual, transcript, options) => {
    expect(actual.provider).toBe(selected.provider); expect(actual.id).toBe(selected.id);
    return f.stream(actual, transcript, options);
  };
  const recovered = await runGeneralAgentSession({ ...config, model: selected, streamFn: recoveredStream,
    input: undefined, history: agent.state.messages, prepareTurn });
  expect(recovered.responseText).toBe("恢复后交付"); expect(execute).toHaveBeenCalledOnce();
});

it("loads a native business extension whose tool updates a typed Pi document", async () => {
  const Notes = defineDoc<{ items: string[] }>({ kind: "skoob.test.notes", version: 1, scope: "conversation", history: "latest", fork: "current", initial: () => ({ items: [] }) });
  const extension = defineExtension({ name: "test.business", tools: [{ name: "save_progress", description: "Save runtime progress",
    parameters: Type.Object({ text: Type.String() }), replay: "safe", execute: async (args, api, context) => {
      await api.commit(async tx => { (await tx.doc(Notes, api.conversationId)).items.push(String((args as { text: string }).text)); }, context);
      return { output: [{ type: "text", text: "进度已保存" }] };
    } }] });
  const f = fixture(n => n === 1 ? { stopReason: "toolUse", content: [{ type: "toolCall", id: "save-note", name: "save_progress", arguments: { text: "第一个场景完成" } }] } : text("扩展已完成"));
  const { scope, config } = setup(f.stream);
  await runGeneralAgentSession({ ...config, durable: { ...config.durable, extensions: [extension] } });
  const session = createSession(await PostgresDurableStorage.open(pool, scope));
  expect(await session.snapshot(Notes, ROOT_CONVERSATION_ID, context)).toEqual({ items: ["第一个场景完成"] });
  expect(await session.snapshot(SkoobRuntimeDoc, ROOT_CONVERSATION_ID, context)).toMatchObject({ references: { ownerId: "owner" } });
  await session.close(context);
});

it("reports a failed native commit to the host and preserves the task for reopening", async () => {
  const f = fixture(() => text("应当保留并恢复")); const { scope, config } = setup(f.stream);
  const onStorageFailure = vi.fn();
  await expect(runGeneralAgentSession({ ...config, durable: { ...config.durable, onStorageFailure,
    openStorage: async () => {
      const storage = await PostgresDurableStorage.open(pool, scope);
      const commit = storage.commit.bind(storage);
      storage.commit = async (writes, context) => {
        if (writes.some(write => write.type === "entry" && write.value.model?.some(message => message.role === "assistant"))) throw new Error("TEST_STORAGE_INTERRUPTED");
        return commit(writes, context);
      };
      return storage;
    },
  } })).rejects.toThrow();
  expect(onStorageFailure).toHaveBeenCalledOnce();
  const result = await runGeneralAgentSession({ ...config, input: undefined });
  expect(result.responseText).toBe("应当保留并恢复");
});

it("settles native cancellation before closing even when the host event waiter is cancelled", async () => {
  const outer = new AbortController();
  const f = fixture(() => ({ stopReason: "toolUse", content: [{ type: "toolCall", id: "cancel-read", name: "read_source", arguments: {} }] }));
  const { scope, config } = setup(f.stream);
  await expect(runGeneralAgentSession({ ...config, signal: outer.signal, durable: { ...config.durable, signal: outer.signal },
    prepareTurn: async () => ({ systemPrompt: "Read", capabilities: [{ available: true, effect: "read", tool: {
      name: "read_source", description: "Read", label: "Read", parameters: Type.Object({}),
      execute: async () => ({ content: [], details: {} }),
    } }] }),
    onEvent: event => { if (event.type === "tool_execution_start") outer.abort("user_cancelled"); },
  })).rejects.toBeDefined();
  const storage = await PostgresDurableStorage.open(pool, scope);
  const tasks = (await storage.scanTasks({}, 100, undefined, context)).items;
  expect(tasks.filter(task => task.state.status !== "terminal")).toHaveLength(0);
  expect((await storage.scanSubmissions({}, 100, undefined, context)).items.every(input => input.status === "unanswered")).toBe(true);
  await storage.close(context);
});

it("returns a business extension task failure to its tool without stopping the conversation", async () => {
  const Probe = defineTask<Record<string, never>, { phase: "probe" }, string>({ name: "test.optional-probe", version: 1,
    initial: () => ({ phase: "probe" }), phases: { probe: async () => { throw new Error("Optional source unavailable"); } },
    abort: async (_task, runtime, context) => { await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context); } });
  const outcomes: string[] = [];
  const extension = defineExtension({ name: "optional.business", tasks: [Probe], tools: [{ name: "probe_source", description: "Probe source",
    parameters: Type.Object({}), execute: async (_args, api, context) => {
      const id = await api.createTask(Probe, {}, { ownership: { kind: "task", taskId: api.taskId } }, context);
      const result = await api.waitForTask(id, context); outcomes.push(result.state.outcome.status);
      return { output: [{ type: "text", text: "可选资料暂不可用，请使用已有证据" }], isError: true };
    } }] });
  const f = fixture(n => n === 1 ? { stopReason: "toolUse", content: [{ type: "toolCall", id: "probe", name: "probe_source", arguments: {} }] } : text("已用已有证据继续完成"));
  const { config } = setup(f.stream);
  const result = await runGeneralAgentSession({ ...config, durable: { ...config.durable, extensions: [extension] } });
  expect(result.responseText).toBe("已用已有证据继续完成"); expect(f.requests).toHaveLength(2);
  expect(outcomes).toEqual(["faulted"]);
});
