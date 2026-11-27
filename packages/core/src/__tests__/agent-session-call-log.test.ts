import { afterEach, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { runAgentSession } from "../agent/agent-session.js";
import { setLlmCallSink, type LlmCallRecord } from "../llm/call-log.js";

const streamSimple = vi.hoisted(() => vi.fn());
vi.mock("@earendil-works/pi-ai/compat", async original => ({ ...await original<typeof import("@earendil-works/pi-ai/compat")>(), streamSimple }));
vi.mock("../agent/llm-stub.js", () => ({ isLlmStubEnabled: () => false }));
afterEach(() => { streamSimple.mockReset(); setLlmCallSink(undefined); vi.restoreAllMocks(); });
const model: Model<Api> = { id: "fixture", name: "Fixture", api: "openai-completions", provider: "fixture", baseUrl: "https://unused.invalid", reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

async function run(rejectResult: boolean, knownTokens: number, failed = true) {
  const rows: LlmCallRecord[] = [];
  setLlmCallSink(row => { rows.push(row); });
  streamSimple.mockImplementation(() => {
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = { role: "assistant", content: failed ? [] : [{ type: "text", text: "公开答复" }], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: failed ? "error" : "stop", ...(failed ? { errorMessage: "upstream failed" } : {}), usage: { input: knownTokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: knownTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    if (rejectResult) vi.spyOn(stream, "result").mockRejectedValue(new Error("Authorization: Bearer canary-stream-secret; prompt canary-stream-manuscript"));
    queueMicrotask(() => { stream.push(failed ? { type: "error", reason: "error", error: message } : { type: "done", reason: "stop", message }); stream.end(); });
    return stream;
  });
  await runAgentSession({ model, apiKey: "fixture-key", sessionKind: "general", sessionId: "fixture-call-log", bookId: null, projectRoot: "/unused", language: "zh", pipeline: {} as never,
    general: { actorId: "owner", history: [], input: { role: "user", timestamp: Date.now(), content: "你好" }, prepareTurn: async () => ({ systemPrompt: "回答用户", capabilities: [] }), authorizedEffects: async () => [] },
  }, "").catch(() => undefined);
  await Promise.resolve();
  expect(streamSimple).toHaveBeenCalledOnce();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ status: failed ? "failed" : "succeeded", node: "agent.general" });
  return rows[0]!;
}

it("records a rejected actual agent stream as unknown usage without leaking transport details", async () => {
  const row = await run(true, 0);
  expect(row.usage).toBeUndefined();
  expect(JSON.stringify(row)).not.toContain("canary-stream-secret");
  expect(JSON.stringify(row)).not.toContain("canary-stream-manuscript");
});
it("does not treat a failed stream's empty usage placeholder as known zero", async () => {
  expect((await run(false, 0)).usage).toBeUndefined();
});
it("preserves observed partial tokens returned by a failed stream", async () => {
  expect((await run(false, 8)).usage).toMatchObject({ promptTokens: 8, completionTokens: 0, totalTokens: 8 });
});
it("conservatively treats a successful Pi stream's unproven empty usage as unknown", async () => {
  expect((await run(false, 0, false)).usage).toBeUndefined();
});
it("retains known usage from a successful Pi stream", async () => {
  expect((await run(false, 8, false)).usage).toMatchObject({ promptTokens: 8, totalTokens: 8 });
});
