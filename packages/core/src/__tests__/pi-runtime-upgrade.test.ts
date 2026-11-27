import { expect, it, vi } from "vitest";
import { Type } from "@sinclair/typebox";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools,
  type Api, type AssistantMessage, type Model, type TranscriptContext } from "@earendil-works/pi-ai";
import { runGeneralAgentSession, type GeneralRuntimeConfig } from "../agent/general/runtime.js";
import { createGeneralContextTransform } from "../agent/interaction/general-context.js";
import { estimatePiContextTokens } from "../llm/provider.js";
import { preserveSystemMessages } from "@skoob/memory/context";

const model: Model<Api> = { id: "pi-upgrade", name: "Fixture", provider: "fixture", api: "openai-completions",
  baseUrl: "http://unused.invalid", reasoning: false, input: ["text"], contextWindow: 24000, maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const usage = { input: 1, output: 2, totalTokens: 3, cacheRead: 0, cacheWrite: 0,
  cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } };
const text = (value: string): AssistantMessage["content"] => [{ type: "text", text: value }];
function fixture(answer: (turn: number) => Pick<AssistantMessage, "content" | "stopReason">) {
  const requests: TranscriptContext[] = [];
  const stream: StreamFn = (_model, context) => {
    requests.push(structuredClone(context));
    const message: AssistantMessage = { role: "assistant", model: model.id, api: model.api, provider: model.provider,
      usage, timestamp: Date.now(), ...answer(requests.length) };
    const result = createAssistantMessageEventStream();
    queueMicrotask(() => { result.push({ type: "done", reason: message.stopReason as "stop" | "length" | "toolUse", message }); result.end(); });
    return result;
  };
  return { stream, requests };
}
function config(streamFn: StreamFn): GeneralRuntimeConfig {
  return { actorId: "owner", sessionId: "pi-upgrade", model, history: [], streamFn,
    input: { role: "user", content: "完成报告", timestamp: 1 }, authorizedEffects: async () => ["read"],
    prepareTurn: async () => ({ systemPrompt: "保留已确认正文", capabilities: [] }) };
}

it("keeps current system rules and tool deltas through downstream projection and recovery", async () => {
  const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "证据" }], details: {} }));
  const read = { available: true, effect: "read" as const, tool: { name: "read_source", label: "Read", description: "Read source",
    parameters: Type.Object({}), execute } };
  const f = fixture(turn => turn === 1 ? { stopReason: "toolUse", content: [{ type: "toolCall", id: "r1", name: "read_source", arguments: {} }] }
    : { stopReason: "stop", content: text("完成") });
  let preparations = 0;
  const saved: AgentMessage[] = [];
  const result = await runGeneralAgentSession({ ...config(f.stream),
    prepareTurn: async () => ({ systemPrompt: ++preparations === 1 ? "规则第一版" : "规则第二版", capabilities: preparations === 1 ? [read] : [] }),
    transformContext: async messages => messages.filter(message => message.role !== "system"),
    onEvent: event => { if (event.type === "message_end") saved.push(event.message); },
  });
  expect(getCurrentSystemPrompt(f.requests[0]!.messages)).toBe("规则第一版");
  expect(getCurrentTools(f.requests[0]!.messages).map(tool => tool.name)).toEqual(["read_source"]);
  expect(getCurrentSystemPrompt(f.requests[1]!.messages)).toBe("规则第二版");
  expect(getCurrentTools(f.requests[1]!.messages)).toEqual([]);
  expect(execute).toHaveBeenCalledOnce();
  expect(saved.filter(message => message.role === "system").length).toBeGreaterThan(0);
  expect(result.errorMessage).toBeUndefined();
  const restored = fixture(() => ({ stopReason: "stop", content: text("接着完成") }));
  await runGeneralAgentSession({ ...config(restored.stream), history: JSON.parse(JSON.stringify(result.messages)) });
  expect(getCurrentSystemPrompt(restored.requests[0]!.messages)).toBe("保留已确认正文");
});

it("continues a length response and delivers both pieces without an extra provider turn", async () => {
  const f = fixture(turn => ({ stopReason: turn === 1 ? "length" : "stop", content: text(turn === 1 ? "上半段" : "下半段") }));
  const result = await runGeneralAgentSession(config(f.stream));
  expect(f.requests).toHaveLength(2);
  expect(result.responseText).toBe("上半段下半段");
  expect(result.errorMessage).toBeUndefined();
  expect(result.messages.filter(message => message.role === "assistant")).toHaveLength(2);
});

it("resumes a checkpoint ending with length while preserving the original prefix positions", async () => {
  const partial: AssistantMessage = { role: "assistant", model: model.id, api: model.api, provider: model.provider,
    usage, timestamp: 2, stopReason: "length", content: text("已保存半段") };
  const history: AgentMessage[] = [{ role: "user", content: "完成报告", timestamp: 1 }, partial];
  const f = fixture(() => ({ stopReason: "stop", content: text("恢复后半段") }));
  const result = await runGeneralAgentSession({ ...config(f.stream), history, input: undefined });
  expect(result.messages.slice(0, 2)).toEqual(history);
  expect(result.responseText).toBe("已保存半段恢复后半段");
  expect(f.requests).toHaveLength(1);
  expect(result.errorMessage).toBeUndefined();
  const next = fixture(() => ({ stopReason: "stop", content: text("新问题的答复") }));
  await runGeneralAgentSession({ ...config(next.stream), history: result.messages,
    input: { role: "user", content: "讨论另一个问题", timestamp: 5 } });
  expect(getCurrentSystemPrompt(next.requests[0]!.messages)).not.toContain("previous response reached its output limit");
});

it("protects transcript system rules and tools when compaction is committed and reopened", async () => {
  const system: AgentMessage = { role: "system", content: "固定规则", sections: { runtime: "当前规则" }, timestamp: 0,
    toolsAdded: [{ name: "read_source", description: "Read", parameters: Type.Object({}) }] };
  const messages: AgentMessage[] = [system, { role: "user", content: "旧资料。".repeat(18000), timestamp: 1 },
    { role: "system", content: "", sections: { runtime: "更新规则" }, timestamp: 2 }, { role: "user", content: "继续", timestamp: 3 }];
  const summarize = vi.fn(async () => "资料摘要");
  const engine = createGeneralContextTransform({ summarize, commit: async () => {} });
  const budget = { systemPrompt: "", contextWindowTokens: 16000, reservedOutputTokens: 1024 };
  const projected = await engine.project(messages, budget);
  expect(engine.getState()).toBeDefined();
  expect(getCurrentSystemPrompt(projected as TranscriptContext["messages"])).toBe("固定规则\n\n更新规则");
  expect(getCurrentTools(projected as TranscriptContext["messages"]).map(tool => tool.name)).toEqual(["read_source"]);
  const protectedAgain = preserveSystemMessages(messages, projected);
  expect(getCurrentSystemPrompt(protectedAgain as TranscriptContext["messages"])).toBe("固定规则\n\n更新规则");
  const reopened = createGeneralContextTransform({ initial: engine.getState(), summarize, commit: async () => {} });
  expect(await reopened.project(messages, budget)).toEqual(projected);
  expect(estimatePiContextTokens({ messages: projected as TranscriptContext["messages"] })).toBeGreaterThan(
    estimatePiContextTokens({ messages: projected.filter(message => message.role !== "system") as TranscriptContext["messages"] }));
});
