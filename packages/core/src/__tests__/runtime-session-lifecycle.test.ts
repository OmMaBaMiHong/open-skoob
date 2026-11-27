import { expect, it, vi } from "vitest";
import type { AgentOptions } from "@earendil-works/pi-agent-core";
import { Type, createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { runRuntimeSession } from "../agent/runtime/loop.js";

const model: Model<Api> = { id: "lifecycle-fixture", name: "Fixture", api: "openai-completions", provider: "fixture", baseUrl: "http://unused.invalid", reasoning: false, input: ["text"], contextWindow: 10000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const streamFn: NonNullable<AgentOptions["streamFn"]> = () => {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "进度保留" }], model: model.id, api: model.api, provider: model.provider, stopReason: "stop", timestamp: Date.now(), usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(); });
  return stream;
};

it("shares prepare, agent acquisition, durable event ordering and settlement across consecutive turns", async () => {
  const order: string[] = [];
  let reused: import("@earendil-works/pi-agent-core").Agent | undefined;
  for (const input of ["第一轮", "继续"]) {
    const result = await runRuntimeSession(async () => {
      order.push("prepare");
      return {
        agent: reused,
        options: { initialState: { model, messages: [] }, streamFn }, input,
        onReady: async agent => { order.push("ready"); reused = agent; },
        onEvent: async event => { await Promise.resolve(); order.push(event.type); },
        complete: async agent => { expect(order.at(-1)).toBe("agent_end"); return agent.state.messages; },
      };
    });
    expect(result.at(-1)).toMatchObject({ role: "assistant", usage: { input: 3, output: 4, totalTokens: 7 } });
  }
  expect(reused?.state.messages.map(message => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
  expect(order.filter(item => item === "prepare")).toHaveLength(2);
});

it("does not acquire or start a model after cancellation while preparing the session", async () => {
  const controller = new AbortController();
  const stream = vi.fn(streamFn);
  const ready = vi.fn();
  await expect(runRuntimeSession(async () => {
    controller.abort(new Error("已停止"));
    return { options: { initialState: { model }, streamFn: stream }, input: "继续", signal: controller.signal,
      onReady: ready, complete: async () => "not delivered" };
  })).rejects.toThrow("已停止");
  expect(ready).not.toHaveBeenCalled();
  expect(stream).not.toHaveBeenCalled();
});

it("settles persistence failure once and never retries a paid model execution", async () => {
  const stream = vi.fn(streamFn); const fail = vi.fn(); const complete = vi.fn();
  await expect(runRuntimeSession(async () => ({
    options: { initialState: { model }, streamFn: stream }, input: "保存结果",
    onEvent: async event => { if (event.type === "message_end" && event.message.role === "assistant") throw new Error("receipt commit failed"); },
    complete, fail,
  }))).rejects.toThrow("receipt commit failed");
  expect(stream).toHaveBeenCalledOnce(); expect(fail).toHaveBeenCalledOnce(); expect(complete).not.toHaveBeenCalled();
});

it.each([
  ["503: All available accounts exhausted", 1, false],
  ["401 unauthorized", 1, false],
  ["schema validation failed: missing chapter title", 4, false],
  ["schema validation failed: missing chapter title", 4, true],
] as const)("settles %s with its original error after %i tool attempts (receipt=%s)", async (failure, expected, receipt) => {
  let requests = 0, executions = 0;
  const failingStream: NonNullable<AgentOptions["streamFn"]> = () => {
    const stream = createAssistantMessageEventStream();
    const n = ++requests;
    const message: AssistantMessage = { role: "assistant", content: n <= 7
      ? [{ type: "toolCall", name: "write_chapter", id: `attempt-${n}`, arguments: { guidance: `different-${n}` } }]
      : [{ type: "text", text: "未完成" }],
      stopReason: n <= 7 ? "toolUse" : "stop", model: model.id, api: model.api, provider: model.provider,
      timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    queueMicrotask(() => { stream.push({ type: "done", reason: n <= 7 ? "toolUse" : "stop", message }); stream.end(message); });
    return stream;
  };
  const complete = vi.fn();
  await expect(runRuntimeSession(() => ({ input: "开始", options: {
    initialState: { model, tools: [{ name: "write_chapter", label: "Write", description: "Write",
      parameters: Type.Object({ guidance: Type.String() }), replay: "safe", execute: async () => {
        executions++;
        if (receipt) return { content: [{ type: "text", text: failure }], details: { status: "failed", message: failure } };
        throw new Error(failure);
      } }] },
    streamFn: failingStream,
  }, complete }))).rejects.toThrow(failure);
  expect(executions).toBe(expected);
  expect(requests).toBe(expected);
  expect(complete).not.toHaveBeenCalled();
});
