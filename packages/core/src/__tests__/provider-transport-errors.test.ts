import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatCompletion, isRetryableLLMError, LLMConnectionError, type LLMClient } from "../llm/provider.js";
import { fetchWithProxy } from "../utils/proxy-fetch.js";
import { CreationFoundationAgent, type CreationFoundationAgentContext } from "../agents/creation-foundation.js";
import { z } from "zod";
import { withLlmCallScope } from "../llm/call-log.js";

vi.mock("../utils/proxy-fetch.js", () => ({ fetchWithProxy: vi.fn() }));
vi.mock("../utils/abortable-delay.js", () => ({ abortableDelay: async (_delay: number, signal?: AbortSignal) => signal?.throwIfAborted() }));
vi.mock("../llm/model-admission.js", () => ({
  withModelAdmission: (_provider: string, signal: AbortSignal | undefined, run: (signal: AbortSignal | undefined) => Promise<unknown>) => run(signal),
}));

const client: LLMClient = {
  provider: "openai", service: "custom", configSource: "studio", apiFormat: "chat", stream: true, _apiKey: "fixture",
  defaults: { temperature: 0.7, maxTokens: 100, thinkingBudget: 0, extra: {} },
  _piModel: { id: "selected-model", name: "selected-model", api: "openai-completions", provider: "openai", baseUrl: "https://api.deepseek.com", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 },
};

describe("native transport diagnostics", () => {
  it.each([{ workflowId: "retry-owner" }, { retryOwner: "agent" as const }])("leaves transient retries to the durable task %j instead of multiplying attempts", async scope => {
    vi.mocked(fetchWithProxy).mockImplementation(async () => new Response('503 Service Unavailable', { status: 503 }));
    await expect(withLlmCallScope(scope, () => chatCompletion({ ...client, stream: false },
      "selected-model", [{ role: "user", content: "ping" }], { retry: true }))).rejects.toThrow();
    expect(fetchWithProxy).toHaveBeenCalledOnce();
  });
  it.each([
    [403, { error: { code: "INSUFFICIENT_BALANCE", message: "insufficient balance" } }, "余额不足。"],
    [429, { code: "USAGE_LIMIT_EXCEEDED", message: 'reason="MONTHLY_LIMIT_EXCEEDED"' }, "套餐月额度已用完。"],
  ])("preserves billing errors without retrying or replacing the model", async (status, body, message) => {
    vi.mocked(fetchWithProxy).mockImplementation(async () => new Response(JSON.stringify(body), { status }));
    const result = await chatCompletion(client, "selected-model", [{ role: "user", content: "ping" }], { onTextDelta: () => {} }).catch(error => error);
    expect(result.message).toBe(message);
    expect(isRetryableLLMError(result)).toBe(false);
    expect(fetchWithProxy).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])("retains the native finish reason for truncation diagnostics (stream=%s)", async stream => {
    vi.mocked(fetchWithProxy).mockResolvedValueOnce(new Response(stream
      ? 'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'
      : JSON.stringify({choices:[{message:{content:"partial"},finish_reason:"length"}]})));
    const result = await chatCompletion({...client,stream}, "selected-model", [{role:"user",content:"ping"}], {retry:false,responseFormat:{type:"json_object"}});
    expect(result).toHaveProperty("finishReason", "length");
  });

  beforeEach(() => { vi.mocked(fetchWithProxy).mockReset(); });
  it("does not buy another outline response when first-delta draft persistence fails", async () => {
    const storageError = new Error("S3 putFile failed: 503 Service Unavailable");
    vi.mocked(fetchWithProxy).mockImplementation(async () => new Response('data: {"choices":[{"delta":{"content":"{\\"goal\\":\\"已收到正文"}}]}\n\n'));
    const agent = new CreationFoundationAgent({ client, model: "selected-model", skills: {}, projectRoot: "/tmp",
      onStageText: async event => { if (event.phase === "delta") throw storageError; },
    } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<unknown> };
    const result = await complete.complete("outline", { input: {}, signal: new AbortController().signal }, "JSON", "大纲", "zh", z.object({ goal: z.string() }), "大纲", true).catch(error => error);
    expect(fetchWithProxy).toHaveBeenCalledOnce();
    expect(result.cause).toBe(storageError);
    expect(isRetryableLLMError(result)).toBe(false);
  });
  it.each(["ECONNRESET", "UND_ERR_CONNECT_TIMEOUT", "EAI_AGAIN"])("preserves nested %s without exposing raw details or blaming baseUrl", async code => {
    const raw = new TypeError("fetch failed", { cause: Object.assign(new Error("private transport details"), { code }) });
    vi.mocked(fetchWithProxy).mockRejectedValueOnce(raw);
    const result = await chatCompletion(client, "selected-model", [{ role: "user", content: "ping" }], { retry: false, onTextDelta: () => {} }).catch(error => error);
    expect(result).toBeInstanceOf(LLMConnectionError);
    expect(result.cause).toBe(raw);
    expect(result.message).toContain(code);
    expect(result.message).not.toContain("是否包含完整路径");
    expect(result.message).not.toContain("private transport details");
    expect(isRetryableLLMError(result)).toBe(true);
    expect(fetchWithProxy).toHaveBeenCalledTimes(1);
  });

  it("recovers a real partial native stream with one batch retry and clears the old preview", async () => {
    let preview = "";
    let reads = 0;
    const cancel = vi.fn(async () => {});
    const initial = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"{\\"goal\\":\\"半截"}}]}\n\n');
    vi.mocked(fetchWithProxy).mockResolvedValueOnce({ ok: true, body: { getReader: () => ({ read: async () => {
      if (reads++ === 0) return { done: false, value: initial };
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket closed"), { code: "ECONNRESET" }) });
    }, cancel }) } } as unknown as Response);
    vi.mocked(fetchWithProxy).mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"{\\"goal\\":\\"完整卷规划\\"}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
    const events: string[] = [];
    const agent = new CreationFoundationAgent({ client, model: "selected-model", skills: {}, projectRoot: "/tmp", onStageText: event => {
      if (event.phase === "start") { events.push(preview); preview = ""; }
      if (event.phase === "delta") preview += event.text;
    } } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<{ output: unknown }> };
    const result = await complete.complete("volume-B8", { input: {}, signal: new AbortController().signal }, "JSON", "第八卷", "zh", z.object({ goal: z.string() }), "第八卷", true);
    expect(result.output).toEqual({ goal: "完整卷规划" });
    expect(preview).toBe('{"goal":"完整卷规划"}');
    expect(events).toContain('{"goal":"半截');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetchWithProxy).toHaveBeenCalledTimes(2);
  });
});

it("records each provider retry once with the same logical identity and a specific gateway cause", async () => {
  const { setLlmCallSink } = await import("../llm/call-log.js");
  const rows: import("../llm/call-log.js").LlmCallRecord[]=[];
  setLlmCallSink(row=>{rows.push(row);});vi.mocked(fetchWithProxy).mockReset();
  vi.mocked(fetchWithProxy).mockImplementation(async()=>Response.json({error:{code:"gateway_queue_full",message:"account concurrency queue full"}},
    {status:429,headers:{"retry-after":"2","x-client-request-id":"gateway-attempt"}}));
  try {
    await expect(chatCompletion({...client,stream:false},"selected-model",[{role:"user",content:"ping"}],{retry:true})).rejects.toThrow();
    expect(fetchWithProxy).toHaveBeenCalledTimes(3);expect(rows).toHaveLength(3);
    expect(new Set(rows.map(row=>row.diagnostics?.logicalCallId)).size).toBe(1);
    expect(rows.map(row=>row.diagnostics?.physicalAttempt)).toEqual([1,2,3]);
    expect(rows.every(row=>row.diagnostics?.httpStatus===429&&row.diagnostics.code==="gateway_queue_full"&&row.diagnostics.retryAfterMs===2000)).toBe(true);
  } finally {setLlmCallSink(undefined);}
});
