import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const mocks = vi.hoisted(() => ({ complete: vi.fn() }));
vi.mock("@skoob/core", async () => ({
  parseModelJson: JSON.parse,
  estimateLLMMessagesTokens: (messages: Array<{ content: string }>) => messages.reduce((sum, message) => sum + message.content.length, 0),
  withLlmCallScope: (_scope: unknown, fn: () => unknown) => fn(),
  currentLlmCallScope: () => ({}),
  chatCompletion: mocks.complete,
  getServiceApiKey: async () => "test",
  createLLMClient: () => ({ defaults: { maxTokens: 8192 } }),
}));
import { createStudioLlmGateway } from "./studio-llm-gateway.js";

const tools = { create_post: { description: "Publish a post", parameters: z.object({ content: z.string().min(1) }) } };
const gateway = () => createStudioLlmGateway({ projectRoot: "/test", timeoutMs: 100, config: { model: "fake", provider: "openai", apiKey: "test" } as never });
beforeEach(() => { mocks.complete.mockReset(); });

describe("simulation model gateway", () => {
  it("leaves output length unset when a JSON caller does not supply it", async () => {
    mocks.complete.mockResolvedValue({ content: '{"events":[]}' });
    await (await gateway()).chatJson([{ role: "user", content: "提炼仿真" }]);
    expect(mocks.complete.mock.calls[0]![3]).not.toHaveProperty("maxTokens");
  });
  it("preserves explicit output length for JSON and prose callers", async () => {
    mocks.complete.mockResolvedValue({ content: '{"events":[]}' });
    const g = await gateway();
    await g.chatJson([{ role: "user", content: "提炼仿真" }], { maxTokens: 12345 });
    await g.generateText({ messages: [], maxTokens: 23456 });
    expect(mocks.complete.mock.calls.map(call => call[3].maxTokens)).toEqual([12345, 23456]);
  });
  it("rejects malformed decisions instead of counting them as silent turns", async () => {
    mocks.complete.mockResolvedValue({ content: "not JSON" });
    await expect((await gateway()).generateText({ messages: [], tools })).rejects.toThrow();
  });
  it("validates action arguments before the engine executes them", async () => {
    mocks.complete.mockResolvedValue({ content: '{"action":"create_post","args":{}}' });
    await expect((await gateway()).generateText({ messages: [], tools })).rejects.toThrow();
  });
  it("preserves actual usage and supports plain text callers without tool instructions", async () => {
    mocks.complete.mockResolvedValue({ content: "a summary", usage: { promptTokens: 5, completionTokens: 7, totalTokens: 12 } });
    const result = await (await gateway()).generateText({ messages: [{ role: "user", content: "Summarize" }] });
    expect(result.text).toBe("a summary");
    expect(result.usage.totalTokens).toBe(12);
    expect(JSON.stringify(mocks.complete.mock.calls[0][2])).not.toContain("AVAILABLE ACTIONS");
  });
  // 线上 9-23：仿真每次决策把整段 system 发两遍（opts.system + messages 里的同一段），
  // 且工具清单排在逐轮变化的信念状态之后，前缀缓存命中率只有 13–16%。
  it("sends the agent system prompt once, with the shared tool block first", async () => {
    mocks.complete.mockResolvedValue({ content: '{"action":"create_post","args":{"content":"hi"}}' });
    const system = "PLATFORM RULES\n\n# YOUR PROFILE\nYour name is 林簿.";
    await (await gateway()).generateText({ system, messages: [{ role: "system", content: system }, { role: "user", content: "observe" }], tools });
    const sent = mocks.complete.mock.calls[0][2] as Array<{ role: string; content: string }>;
    expect(sent.filter((m) => m.role === "system")).toHaveLength(1);
    expect(sent[0].content.startsWith("AVAILABLE ACTIONS")).toBe(true);
    expect(sent[0].content.indexOf("PLATFORM RULES")).toBeGreaterThan(sent[0].content.indexOf("Respond with ONLY"));
    expect(sent.at(-1)).toEqual({ role: "user", content: "observe" });
  });
  it("forwards cancellation to an already running upstream call", async () => {
    let upstream: AbortSignal | undefined;
    mocks.complete.mockImplementation(async (_client, _model, _messages, options) => {
      upstream = options.signal;
      return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
    });
    const controller = new AbortController();
    const pending = (await gateway()).generateText({ messages: [], signal: controller.signal });
    const assertion = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(upstream).toBeDefined());
    controller.abort();
    const abortedImmediately = upstream?.aborted;
    await assertion;
    expect(abortedImmediately).toBe(true);
  });
});

it("repairs one invalid decision using the same model and counts both calls", async () => {
  mocks.complete.mockResolvedValueOnce({ content: '{"action":"create_post","args":{"content":"bad "quote""}}', usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 } });
  mocks.complete.mockResolvedValueOnce({ content: '{"action":"create_post","args":{"content":"valid"}}', usage: { promptTokens: 4, completionTokens: 5, totalTokens: 9 } });
  const result = await (await gateway()).generateText({ messages: [], tools });
  expect(result.toolCalls).toEqual([{ toolName: "create_post", args: { content: "valid" } }]);
  expect(result.usage.totalTokens).toBe(14);
  expect(mocks.complete.mock.calls.map(call => call[1])).toEqual(["fake", "fake"]);
});
it("limits correction and never invents a successful silent action", async () => {
  mocks.complete.mockResolvedValue({ content: "invalid" });
  await expect((await gateway()).generateText({ messages: [], tools })).rejects.toThrow();
  expect(mocks.complete).toHaveBeenCalledTimes(3);
});
it("distinguishes the gateway deadline from caller cancellation", async () => {
  mocks.complete.mockImplementation(async (_c, _m, _p, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(new Error("Request was aborted")), { once: true });
  }));
  await expect((await gateway()).generateText({ messages: [], tools })).rejects.toMatchObject({ name: "TimeoutError" });
  expect(mocks.complete).toHaveBeenCalledTimes(2);
});

it("requests constrained JSON for actions and chatJson, but leaves prose unrestricted", async () => {
  mocks.complete.mockResolvedValue({ content: '{"action":"create_post","args":{"content":"valid"}}' });
  const g = await gateway();
  await g.generateText({ messages: [], tools });
  await g.chatJson([{ role: "user", content: "JSON summary" }]);
  await g.chat("prose");
  expect(mocks.complete.mock.calls.map(call => call[3].responseFormat)).toEqual([{ type: "json_object" }, { type: "json_object" }, undefined]);
});

it.each(["length", "max_tokens"])("never executes even valid JSON when the upstream signals %s", async finishReason => {
  mocks.complete.mockResolvedValueOnce({ content: '{"action":"create_post","args":{"content":"partial"}}', finishReason });
  mocks.complete.mockResolvedValueOnce({ content: '{"action":"create_post","args":{"content":"complete"}}', finishReason: "stop" });
  const result = await (await gateway()).generateText({ messages: [], tools, maxTokens: 1024 });
  expect(result.toolCalls[0].args.content).toBe("complete");
  expect(mocks.complete.mock.calls.map(call => call[3].maxTokens)).toEqual([1024, 1024]);
});

it("does not salvage a closed inner action from an unclosed root array", async () => {
  mocks.complete.mockResolvedValueOnce({ content: '[{"action":"create_post","args":{"content":"incomplete root"}}' });
  mocks.complete.mockResolvedValueOnce({ content: '{"action":"create_post","args":{"content":"whole root"}}' });
  const result = await (await gateway()).generateText({ messages: [], tools });
  expect(result.toolCalls[0].args.content).toBe("whole root");
});

it("can recover truncation then invalid syntax without discarding the original task", async () => {
  mocks.complete.mockResolvedValueOnce({ content: '{"action":"create_post","args":{"content":"unfinished', finishReason: "length" });
  mocks.complete.mockResolvedValueOnce({ content: '{"action":"create_post","args":{"content":"bad "quote""}}', finishReason: "stop" });
  mocks.complete.mockResolvedValueOnce({ content: '{"action":"create_post","args":{"content":"complete"}}', finishReason: "stop" });
  const result = await (await gateway()).generateText({ messages: [{ role: "user", content: "Keep this story constraint" }], tools });
  expect(result.toolCalls[0].args.content).toBe("complete");
  expect(mocks.complete.mock.calls.every(call => JSON.stringify(call[2]).includes("Keep this story constraint"))).toBe(true);
  expect(JSON.stringify(mocks.complete.mock.calls[1][2])).not.toContain("unfinished");
  expect(mocks.complete.mock.calls[2][2]).toHaveLength(4);
});

it("retries a timed out action without executing or losing the task, then continues with valid output", async () => {
  mocks.complete.mockRejectedValueOnce(new DOMException("deadline", "TimeoutError"));
  mocks.complete.mockResolvedValueOnce({ content: '{"action":"create_post","args":{"content":"recovered"}}' });
  const result = await (await gateway()).generateText({ messages: [{ role: "user", content: "original" }], tools });
  expect(result.toolCalls[0].args.content).toBe("recovered");
  expect(mocks.complete.mock.calls[1][2]).toEqual(mocks.complete.mock.calls[0][2]);
});

it("does not replace an explicit output length during recovery", async () => {
  mocks.complete.mockResolvedValueOnce({ content: "partial", finishReason: "length" });
  mocks.complete.mockResolvedValueOnce({ content: '{"action":"create_post","args":{"content":"done"}}' });
  await (await gateway()).generateText({ messages: [], tools, maxTokens: 6000 });
  expect(mocks.complete.mock.calls[1][3].maxTokens).toBe(6000);
});

it("does not turn authentication failures into repeated recovery requests", async () => {
  mocks.complete.mockRejectedValue(new Error("401 invalid key"));
  await expect((await gateway()).generateText({ messages: [], tools })).rejects.toThrow("401");
  expect(mocks.complete).toHaveBeenCalledTimes(1);
});

it("retains private failure evidence including finish reason without logging story content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "simulation-json-"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    mocks.complete.mockResolvedValueOnce({ content: '{"privateStory":"unfinished', finishReason: "length", usage: { completionTokens: 128 } });
    mocks.complete.mockResolvedValueOnce({ content: '{"action":"create_post","args":{"content":"valid"}}', finishReason: "stop" });
    const g = await createStudioLlmGateway({ projectRoot: "/test", diagnosticDir: dir, config: { model: "fake" } as never });
    await g.generateText({ messages: [], tools, maxTokens: 128 });
    const evidence = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), "utf8"));
    expect(evidence).toMatchObject({ model: "fake", kind: "length", maxTokens: 128, finishReason: "length", content: '{"privateStory":"unfinished' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("privateStory");
  } finally { warn.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
});

it("fits optional simulation memory without dropping instructions or adding model requests", async () => {
  mocks.complete.mockResolvedValue({ content: "done" });
  const client = { defaults: { maxTokens: 20 }, _piModel: { contextWindow: 100 } };
  const gateway = await createStudioLlmGateway({ projectRoot: "/test", config: { model: "selected" } as never, client: client as never });
  await gateway.generateText({ system: "persona", messages: [{ role: "user", content: "current task" }], optionalContext: [
    { source: "old", content: "x".repeat(1000) },
    { source: "recent", content: "recent fact" },
    { source: "duplicate", content: "recent fact" },
  ] });
  expect(mocks.complete).toHaveBeenCalledTimes(1);
  expect(mocks.complete.mock.calls[0][1]).toBe("selected");
  expect(mocks.complete.mock.calls[0][2]).toEqual([
    { role: "system", content: "persona" }, { role: "user", content: "current task\n\nrecent fact" },
  ]);
});

it("drops optional recall on structured recovery while retaining the author task", async () => {
  mocks.complete.mockResolvedValueOnce({ content: '{"action":', finishReason: "length" })
    .mockResolvedValueOnce({ content: '{"action":"create_post","args":{"content":"done"}}', finishReason: "stop" });
  const client = { defaults: { maxTokens: 50 }, _piModel: { contextWindow: 1000 } };
  const gateway = await createStudioLlmGateway({ projectRoot: "/test", config: { model: "selected" } as never, client: client as never });
  await gateway.generateText({ system: "persona", messages: [{ role: "user", content: "author task" }],
    tools, optionalContext: [{ source: "memory", content: "OPTIONAL_RECALL" }] });
  expect(JSON.stringify(mocks.complete.mock.calls[0][2])).toContain("OPTIONAL_RECALL");
  expect(JSON.stringify(mocks.complete.mock.calls[1][2])).not.toContain("OPTIONAL_RECALL");
  expect(JSON.stringify(mocks.complete.mock.calls[1][2])).toContain("author task");
});
