vi.mock("../llm/model-admission.js", () => ({
  withModelAdmission: (_provider: string, signal: AbortSignal | undefined, execute: (signal: AbortSignal | undefined) => Promise<unknown>) => execute(signal),
}));
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai/compat";
import { chatCompletion, type LLMClient } from "../llm/provider.js";
import { captureLlmCallIds, callerSite, logLlmCall, recordLlmCall, noteGatewayRequestId, setLlmCallSink, withLlmCallScope, type LlmCallRecord } from "../llm/call-log.js";

const mockStreamSimple = vi.fn();
vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => ({
  ...await importOriginal<typeof import("@earendil-works/pi-ai/compat")>(),
  streamSimple: (...args: unknown[]) => mockStreamSimple(...args),
}));

const USAGE = { input: 900, output: 120, cacheRead: 3000, cacheWrite: 0, totalTokens: 4020, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const message = (text: string): AssistantMessage => ({ role: "assistant", content: text ? [{ type: "text", text }] : [], api: "openai-completions" as Api, provider: "openai", model: "m", usage: USAGE, stopReason: "stop", timestamp: 0 });
const stream = (text: string) => ({ async *[Symbol.asyncIterator]() {
  if (text) yield { type: "text_delta", contentIndex: 0, delta: text, partial: message(text) };
  yield { type: "done", reason: "stop", message: message(text) };
} });
const MODEL: Model<Api> = { id: "m", name: "m", api: "openai-completions", provider: "openai", baseUrl: "https://relay.test/v1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 8192 };
const client: LLMClient = { provider: "openai", service: "gaotk", apiFormat: "chat", stream: true, _piModel: MODEL, _apiKey: "k", defaults: { temperature: 0.7, maxTokens: 1024, thinkingBudget: 0, extra: {} } };

afterEach(() => { setLlmCallSink(undefined); mockStreamSimple.mockReset(); });

describe("llm call log", () => {
  it("captures physical references for a durable stage without requiring a log sink", async () => {
    const captured = await captureLlmCallIds(async () => {
      await logLlmCall({ service: "s", model: "m" }, async () => ({ usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }));
      recordLlmCall({ service: "s", model: "m", status: "failed", startedAt: new Date(), durationMs: 1 });
      return "stage-result";
    });
    expect(captured.value).toBe("stage-result");
    expect(captured.callIds).toHaveLength(2);
    expect(new Set(captured.callIds).size).toBe(2);
  });
  it("keeps concurrent attempts isolated and assigns an ID to every physical call", async () => {
    const rows: LlmCallRecord[] = [];
    setLlmCallSink((r) => { rows.push(r); });
    await Promise.all([1, 2].map((attempt) => withLlmCallScope({ workflowId: `wf-${attempt}`, attempt, ownerUserId: `owner-${attempt}` }, () =>
      withLlmCallScope({ node: "chapter.writer", stage: "chapter.writer" }, async () => {
        await logLlmCall({ service: "s", model: "m" }, async () => {
          await Promise.resolve();
          noteGatewayRequestId(`gateway-${attempt}`);
          return { usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 } };
        });
      }))));
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.callId)).size).toBe(2);
    for (const row of rows) {
      expect(row.callId).toMatch(/^[0-9a-f-]{36}$/);
      expect(row).toMatchObject({ workflowId: `wf-${row.attempt}`, ownerUserId: `owner-${row.attempt}`, gatewayRequestId: `gateway-${row.attempt}`, stage: "chapter.writer" });
    }
  });

  it("retains unknown failed usage and IDs for both retry and streaming records", async () => {
    const rows: LlmCallRecord[] = [];
    setLlmCallSink(async (r) => { rows.push(r); throw new Error("async sink down"); });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(logLlmCall({ service: "s", model: "m" }, async () => { throw new Error("network failure"); })).rejects.toThrow("network failure");
      recordLlmCall({ service: "s", model: "m", status: "succeeded", startedAt: new Date(), durationMs: 1 });
      await Promise.resolve();
      expect(rows.map((r) => r.status)).toEqual(["failed", "succeeded"]);
      expect(rows[0].usage).toBeUndefined();
      expect(rows.every((r) => Boolean(r.callId))).toBe(true);
      expect(warning).toHaveBeenCalled();
    } finally { warning.mockRestore(); }
  });
  it("records every physical attempt with scope labels, call site and usage", async () => {
    const rows: LlmCallRecord[] = [];
    setLlmCallSink((r) => { rows.push(r); });
    mockStreamSimple.mockReturnValue(stream("ok"));
    await withLlmCallScope({ workflowId: "wf-1", step: "outline", stepId: "outline" }, () =>
      withLlmCallScope({ node: "sim.decision" }, () => chatCompletion(client, "m", [{ role: "user", content: "hi" }], { retry: false })));
    expect(rows).toHaveLength(1);
    expect(mockStreamSimple.mock.calls.at(-1)?.[2]).toMatchObject({maxRetries:0});
    expect(rows[0]).toMatchObject({ workflowId: "wf-1", step: "outline", node: "sim.decision", service: "gaotk", model: "m", status: "succeeded" });
    expect(rows[0].usage).toMatchObject({ cacheReadTokens: 3000, completionTokens: 120 });
    expect(rows[0].site).toContain("llm-call-log.test");
  });

  it("records failed attempts too, and a broken sink never breaks the call", async () => {
    const rows: LlmCallRecord[] = [];
    setLlmCallSink((r) => { rows.push(r); throw new Error("db down"); });
    mockStreamSimple.mockReturnValueOnce(stream("")).mockReturnValueOnce(stream("second"));
    const response = await chatCompletion(client, "m", [{ role: "user", content: "hi" }], {});
    expect(response.content).toBe("second");
    expect(rows.map((r) => r.status)).toEqual(["failed", "succeeded"]);
    expect(rows[0].error).toContain("EmptyLLMResponseError");
  });

  it("names the first frame outside the provider as the call site", () => {
    const stack = [
      "Error",
      "    at logLlmCall (file:///app/packages/core/dist/llm/call-log.js:10:5)",
      "    at attempt (file:///app/packages/core/dist/llm/provider.js:1400:12)",
      "    at async WriterAgent.settle (file:///app/packages/core/dist/agents/writer.js:665:20)",
    ].join("\n");
    expect(callerSite(stack)).toBe("WriterAgent.settle (writer.js)");
  });
  it("does not persist request secrets or prompt text from error messages", async () => {
    const rows: LlmCallRecord[] = [];
    setLlmCallSink((r) => { rows.push(r); });
    const error = new Error("Authorization: Bearer credential-canary; prompt-canary");
    await expect(logLlmCall({ service: "s", model: "m" }, async () => { throw error; })).rejects.toBe(error);
    expect(JSON.stringify(rows)).not.toContain("credential-canary");
    expect(JSON.stringify(rows)).not.toContain("prompt-canary");
    expect(rows[0].error).toContain("Error");
  });
  it("does not expose credentials through asynchronous sink warnings", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setLlmCallSink(async () => { throw new Error("credential-canary prompt-canary database failed"); });
    try {
      await logLlmCall({ service: "s", model: "m" }, async () => ({ usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }));
      await Promise.resolve();
      expect(warning).toHaveBeenCalled();
      expect(JSON.stringify(warning.mock.calls)).not.toContain("credential-canary");
      expect(JSON.stringify(warning.mock.calls)).not.toContain("prompt-canary");
    } finally { warning.mockRestore(); }
  });

});

it("keeps nested tool call IDs in both the tool receipt and the enclosing chapter checkpoint", async () => {
  const chapter = await captureLlmCallIds(async () => {
    const tool = await captureLlmCallIds(async () => {
      recordLlmCall({ service: "test", model: "test", status: "succeeded", startedAt: new Date(), durationMs: 1 });
    });
    return tool;
  });
  expect(chapter.callIds).toEqual(chapter.value.callIds);
  expect(chapter.callIds).toHaveLength(1);
});

it("keeps structured gateway causes and logical attempt lineage without provider prose", async () => {
  const { noteLlmErrorResponse } = await import("../llm/call-log.js");
  const rows: LlmCallRecord[]=[];setLlmCallSink(row=>{rows.push(row);});
  await expect(logLlmCall({service:"gateway",model:"m",diagnostics:{logicalCallId:"logical-1",physicalAttempt:2,retryLayer:"provider"}},async()=>{
    noteLlmErrorResponse(429,JSON.stringify({error:{code:"gateway_concurrency_limit",message:"user concurrency; credential-canary; prompt-canary"}}),3000);
    throw new Error("provider prompt-canary");
  })).rejects.toThrow();
  expect(rows[0].diagnostics).toMatchObject({httpStatus:429,code:"gateway_concurrency_limit",slotType:"user",retryAfterMs:3000,logicalCallId:"logical-1",physicalAttempt:2});
  expect(JSON.stringify(rows)).not.toContain("prompt-canary");expect(JSON.stringify(rows)).not.toContain("credential-canary");
  recordLlmCall({service:"gateway",model:"m",status:"failed",startedAt:new Date(),durationMs:1,error:'429 {"error":{"code":"gateway_queue_full","message":"prompt-canary"}}'});
  expect(rows[1].diagnostics).toMatchObject({httpStatus:429,code:"gateway_queue_full"});
  expect(JSON.stringify(rows[1])).not.toContain("prompt-canary");
});

it("recognizes the gateway's actual concurrency and upstream rate-limit response shapes", async () => {
  const { llmFailureDiagnostics } = await import("../llm/call-log.js");
  for (const slotType of ["user", "account"] as const) {
    expect(llmFailureDiagnostics({status:429,error:{type:"rate_limit_error",code:"gateway_concurrency_limit",message:`Concurrency limit exceeded for ${slotType}, please retry later`}}))
      .toEqual({httpStatus:429,code:"gateway_concurrency_limit",origin:"gateway",slotType});
  }
  expect(llmFailureDiagnostics({status:429,error:{type:"rate_limit_error",message:"All available accounts are currently rate-limited. Please retry later."}}))
    .toEqual({httpStatus:429,code:"rate_limit_error",origin:"upstream"});
  expect(llmFailureDiagnostics({status:429,error:{type:"rate_limit_error",code:"gateway_queue_full",message:"Too many pending requests, please retry later"}}))
    .toEqual({httpStatus:429,code:"gateway_queue_full",origin:"gateway"});
});

it("records the actual DNS target from nested transport causes and rethrows the original error", async () => {
  const cause = Object.assign(new Error("credential-canary prompt-canary"), {
    code: "ENOTFOUND", syscall: "getaddrinfo", hostname: "proxy.example.test",
  });
  const error = new TypeError("fetch failed credential-canary", { cause });
  const rows: LlmCallRecord[] = [];
  setLlmCallSink(row => { rows.push(row); });
  await expect(logLlmCall({ service: "selected", model: "selected" }, async () => { throw error; })).rejects.toBe(error);
  expect(rows[0].diagnostics).toEqual({ code: "ENOTFOUND", syscall: "getaddrinfo", hostname: "proxy.example.test" });
  expect(JSON.stringify(rows)).not.toContain("credential-canary");
  expect(JSON.stringify(rows)).not.toContain("prompt-canary");
});

it("does not persist URLs or provider text in transport fact fields", async () => {
  const { llmFailureDiagnostics } = await import("../llm/call-log.js");
  expect(llmFailureDiagnostics({ code: "ENOTFOUND", syscall: "getaddrinfo credential-canary", hostname: "https://user:credential-canary@proxy.test?token=secret" }))
    .toEqual({ code: "ENOTFOUND" });
  expect(llmFailureDiagnostics("ECONNRESET credential-canary")).toEqual({ code: "ECONNRESET" });
});
