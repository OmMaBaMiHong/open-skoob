vi.mock("../llm/model-admission.js", () => ({
  withModelAdmission: (_provider: string, signal: AbortSignal | undefined, execute: (signal: AbortSignal | undefined) => Promise<unknown>) => execute(signal),
}));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai/compat";
import { chatCompletion, createLLMClient, EmptyLLMResponseError, type LLMClient } from "../llm/provider.js";
import { setModelThinkingEnabled, setThinkingNodeOverrides, withRequestThinkingOverride } from "../llm/thinking-policy.js";
import { withLlmCallScope, setLlmCallSink, type LlmCallRecord } from "../llm/call-log.js";
import { guardedStreamSimple } from "../agent/runtime/model-stream.js";

const mockStreamSimple = vi.fn();
vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => ({
  ...await importOriginal<typeof import("@earendil-works/pi-ai/compat")>(),
  streamSimple: (...args: unknown[]) => mockStreamSimple(...args),
}));

const USAGE = { input: 330, output: 809, cacheRead: 0, cacheWrite: 0, totalTokens: 1139, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function message(text: string): AssistantMessage {
  return { role: "assistant", content: text ? [{ type: "text", text }] : [], api: "openai-completions" as Api, provider: "openai", model: "deepseek-flash", usage: USAGE, stopReason: "stop", timestamp: Date.now() };
}
function stream(text: string) {
  const events = [
    ...(text ? [{ type: "text_delta", contentIndex: 0, delta: text, partial: message(text) }] : [{ type: "thinking_delta", contentIndex: 0, delta: "先想想……", partial: message("") }]),
    { type: "done", reason: "stop", message: message(text) },
  ];
  return { async *[Symbol.asyncIterator]() { yield* events; }, result: async () => message(text) };
}

// 线上 admin 的配置:gaotk 中转站 + deepseek-flash。pi-ai 按 baseUrl 识别不出 DeepSeek。
const RELAY_MODEL: Model<Api> = {
  id: "deepseek-flash", name: "deepseek-flash", api: "openai-completions", provider: "openai",
  baseUrl: "https://lai.gaotk.com/v1", reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 8192,
};
function relayClient(thinkingBudget = 0): LLMClient {
  return { provider: "openai", service: "gaotk", apiFormat: "chat", stream: true, _piModel: RELAY_MODEL, _apiKey: "k", defaults: { temperature: 0.7, maxTokens: 4096, thinkingBudget, extra: {} } };
}
async function sentPayload(options: Parameters<typeof chatCompletion>[3] = {}, client = relayClient(), model = "deepseek-flash") {
  mockStreamSimple.mockReturnValue(stream("{}"));
  await chatCompletion(client, model, [{ role: "user", content: "hi" }], { retry: false, ...options });
  const opts = mockStreamSimple.mock.calls.at(-1)![2] as { onPayload?: (p: unknown, m: Model<Api>) => unknown; reasoning?: unknown };
  return { opts, payload: (opts.onPayload?.({ model, messages: [] }, RELAY_MODEL) ?? { model, messages: [] }) as Record<string, unknown> };
}

beforeEach(() => { mockStreamSimple.mockReset(); setModelThinkingEnabled(false); setThinkingNodeOverrides({}); });
afterEach(() => { setModelThinkingEnabled(false); setLlmCallSink(undefined); vi.unstubAllGlobals(); });

describe("platform thinking switch", () => {
  it("records the requested off choice separately from an always-on model's low compatibility mode", async () => {
    const rows: LlmCallRecord[] = []; setLlmCallSink(row => { rows.push(row); });
    await withRequestThinkingOverride(false, () => sentPayload({}, relayClient(), "kimi-k3"));
    expect(rows.at(-1)?.diagnostics).toMatchObject({ requestedThinking: false, appliedThinkingMode: "low" });
  });
  it("disables thinking for relay DeepSeek free-text calls by default", async () => {
    const { payload } = await sentPayload();
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.response_format).toBeUndefined();
  });

  it.each([false, true])("preserves platform thinking=%s for relay DeepSeek structured calls", async thinking => {
    setModelThinkingEnabled(thinking);
    const { payload } = await sentPayload({ responseFormat: { type: "json_object" } });
    expect(payload.thinking).toEqual({ type: thinking ? "enabled" : "disabled" });
    expect(payload.response_format).toEqual({ type: "json_object" });
  });

  it("explicitly enables free-text thinking when the switch is on", async () => {
    setModelThinkingEnabled(true);
    const { payload } = await sentPayload();
    expect(payload.thinking).toEqual({ type: "enabled" });
  });

  it.each([false, true])("uses the node override and otherwise inherits platform thinking=%s for structured calls", async thinking => {
    setModelThinkingEnabled(thinking);
    setThinkingNodeOverrides({ "deconstruct.entity relations": !thinking });
    const scoped = await withLlmCallScope({ node: "deconstruct.entity relations" }, () => sentPayload({ responseFormat: { type: "json_object" } }));
    expect(scoped.payload.thinking).toEqual({ type: thinking ? "disabled" : "enabled" });
    expect(scoped.payload.response_format).toEqual({ type: "json_object" });
    const other = await withLlmCallScope({ node: "deconstruct.profiling" }, () => sentPayload({ responseFormat: { type: "json_object" } }));
    expect(other.payload.thinking).toEqual({ type: thinking ? "enabled" : "disabled" });
  });

  it("does not turn legacy thinkingBudget into a platform reasoning limit", async () => {
    const { opts, payload } = await sentPayload({}, relayClient(4096), "openskoob-big-pickle");
    expect(payload).toEqual({ model: "openskoob-big-pickle", messages: [] });
    expect(opts.reasoning).toBeUndefined();
    setModelThinkingEnabled(true);
    const enabled = (await sentPayload({}, relayClient(4096), "openskoob-big-pickle")).opts;
    expect(enabled.reasoning).toBeUndefined();
    expect(enabled).not.toHaveProperty("thinkingBudgets");
  });

  it.each([false, true])("preserves the request thinking=%s over platform, node and structured defaults", async thinking => {
    setModelThinkingEnabled(!thinking);
    setThinkingNodeOverrides({ "deconstruct.cycle summary": !thinking });
    const { payload } = await withRequestThinkingOverride(thinking, () =>
      withLlmCallScope({ node: "deconstruct.cycle summary" }, () => sentPayload({ responseFormat: { type: "json_object" } })));
    expect(payload.thinking).toEqual({ type: thinking ? "enabled" : "disabled" });
    expect(payload.response_format).toEqual({ type: "json_object" });
  });
});

describe("Responses thinking control", () => {
  it.each([false, true])("sends a real thinking=%s selection for GPT-5.4 whose provider default is none", async thinking => {
    const client: LLMClient = { ...relayClient(), service: "openai", apiFormat: "responses", _piModel: { ...RELAY_MODEL, id: "gpt-5.4", api: "openai-responses", reasoning: true } };
    mockStreamSimple.mockReturnValue(stream("{}"));
    await withRequestThinkingOverride(thinking, () => chatCompletion(client, "gpt-5.4", [{ role: "user", content: "分析" }], { retry: false }));
    const opts = mockStreamSimple.mock.calls.at(-1)![2];
    expect((await opts.onPayload({ reasoning: { effort: "none" } }, client._piModel)).reasoning.effort).toBe(thinking ? "medium" : "none");
  });
  const cases = [
    { thinking: false, effort: "high", expected: "none", structured: true },
    { thinking: false, effort: undefined, expected: "none", structured: false },
    { thinking: true, effort: undefined, expected: undefined, structured: false },
    { thinking: true, effort: "low", expected: "low", structured: true },
    { thinking: true, effort: "none", expected: "none", structured: true },
  ];

  it.each(cases)("maps Pi thinking=$thinking effort=$effort with structured=$structured", async ({ thinking, effort, expected, structured }) => {
    const base = relayClient();
    const client: LLMClient = { ...base, apiFormat: "responses", _piModel: { ...RELAY_MODEL, api: "openai-responses" },
      defaults: { ...base.defaults, extra: effort ? { reasoning: { effort } } : {} } };
    mockStreamSimple.mockReturnValue(stream("{}"));
    await withRequestThinkingOverride(thinking, () => chatCompletion(client, "deepseek-v4-pro-0813", [{ role: "user", content: "Return JSON" }], {
      retry: false, ...(structured ? { responseFormat: { type: "json_object" } as const } : {}),
    }));
    const opts = mockStreamSimple.mock.calls.at(-1)![2] as { onPayload?: (p: unknown, m: Model<Api>) => unknown };
    const original = { model: "deepseek-v4-pro-0813", reasoning: { ...(effort ? { effort } : {}), summary: "auto" }, text: { verbosity: "low" } };
    const payload = (opts.onPayload?.(original, client._piModel!) ?? original) as Record<string, unknown>;
    expect(payload.thinking).toBeUndefined();
    expect(payload.reasoning_effort).toBeUndefined();
    expect(payload.reasoning).toEqual({ ...(expected === undefined ? {} : { effort: expected }), summary: "auto" });
    expect(payload.text).toEqual({ verbosity: "low", ...(structured ? { format: { type: "json_object" } } : {}) });
  });

  it.each(cases)("maps native thinking=$thinking effort=$effort with structured=$structured", async ({ thinking, effort, expected, structured }) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      output: [{ type: "message", content: [{ type: "output_text", text: "{}" }] }], usage: {},
    }), { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const base = relayClient();
    const client: LLMClient = { ...base, service: "custom", configSource: "studio", stream: false, apiFormat: "responses", _piModel: { ...RELAY_MODEL, api: "openai-responses" },
      defaults: { ...base.defaults, extra: { reasoning: { ...(effort ? { effort } : {}), summary: "auto" } } } };
    await withRequestThinkingOverride(thinking, () => chatCompletion(client, "deepseek-v4-pro-0813", [{ role: "user", content: "Return JSON" }], {
      retry: false, ...(structured ? { responseFormat: { type: "json_object" } as const } : {}),
    }));
    const payload = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(payload.thinking).toBeUndefined();
    expect(payload.reasoning_effort).toBeUndefined();
    expect(payload.reasoning).toEqual({ ...(expected === undefined ? {} : { effort: expected }), summary: "auto" });
    if (structured) expect(payload.text).toEqual({ format: { type: "json_object" } });
  });
});

describe("Agent stream thinking switch", () => {
  it("keeps legacy Claude manual thinking without inventing a numeric budget", async () => {
    const model: Model<Api> = { ...RELAY_MODEL, id: "claude-sonnet-4-5", api: "anthropic-messages", provider: "anthropic", reasoning: true };
    mockStreamSimple.mockReturnValue(stream("{}"));
    const result = withRequestThinkingOverride(true, () => guardedStreamSimple(model, { messages: [] }));
    await result.result();
    const opts = mockStreamSimple.mock.calls.at(-1)![2];
    expect((await opts.onPayload({}, model)).thinking).toEqual({ type: "enabled" });
  });
  it.each(["openai-completions", "anthropic-messages"] as const)("enables the existing MiniMax M3 model over %s", async api => {
    const model: Model<Api> = { ...RELAY_MODEL, id: "MiniMax-M3", api, provider: "minimax", reasoning: true };
    mockStreamSimple.mockReturnValue(stream("{}"));
    const output = withRequestThinkingOverride(true, () => guardedStreamSimple(model, { messages: [] }));
    await output.result();
    const opts = mockStreamSimple.mock.calls.at(-1)![2];
    const payload = await opts.onPayload({ thinking: { type: "disabled" } }, model);
    expect(payload.thinking).toEqual({ type: api === "anthropic-messages" ? "adaptive" : "enabled" });
  });
  it.each([
    ["claude-opus-5-5", "adaptive"], ["claude-fable-5-1", "adaptive"], ["claude-sonnet-5-5", "between_tools"],
  ])("keeps the confirmed lowest supported mode when %s cannot fully disable", async (id, type) => {
    const model: Model<Api> = { ...RELAY_MODEL, id, api: "anthropic-messages", provider: "anthropic", reasoning: true };
    mockStreamSimple.mockReturnValue(stream("{}"));
    const output = withRequestThinkingOverride(false, () => guardedStreamSimple(model, { messages: [] }));
    await output.result();
    const opts = mockStreamSimple.mock.calls.at(-1)![2];
    expect(await opts.onPayload({ thinking: { type: "disabled" } }, model)).toMatchObject({ thinking: { type }, output_config: { effort: "low" } });
  });
  it.each([false, true])("applies Anthropic thinking=%s to Pi completions and Agent streams without a budget", async thinking => {
    const model: Model<Api> = { ...RELAY_MODEL, id: "claude-sonnet-4-6", api: "anthropic-messages", provider: "anthropic", reasoning: true };
    const client: LLMClient = { ...relayClient(), provider: "anthropic", _piModel: model };
    mockStreamSimple.mockReturnValue(stream("{}"));
    await withRequestThinkingOverride(thinking, () => chatCompletion(client, model.id, [{ role: "user", content: "分析" }], { retry: false }));
    let opts = mockStreamSimple.mock.calls.at(-1)![2];
    expect(await opts.onPayload({ thinking: { type: "disabled" } }, model)).toMatchObject({ thinking: { type: thinking ? "adaptive" : "disabled" } });
    const result = withRequestThinkingOverride(thinking, () => guardedStreamSimple(model, { messages: [] }));
    await result.result();
    opts = mockStreamSimple.mock.calls.at(-1)![2];
    const payload = await opts.onPayload({ thinking: { type: "disabled" } }, model);
    expect(payload.thinking).toEqual({ type: thinking ? "adaptive" : "disabled" });
    expect(payload.output_config).toBeUndefined();
  });
  it.each([false, true])("preserves thinking=%s for Chat and Responses without setting a thinking budget", async thinking => {
    for (const api of ["openai-completions", "openai-responses"] as const) {
      const model = { ...RELAY_MODEL, api };
      mockStreamSimple.mockReturnValue(stream("{}"));
      const output = withRequestThinkingOverride(thinking, () => guardedStreamSimple(model, { messages: [] }, { apiKey: "fixture" }));
      await output.result();
      const opts = mockStreamSimple.mock.calls.at(-1)![2] as { onPayload: (value: unknown, model: Model<Api>) => Promise<Record<string, unknown>> };
      const payload = await opts.onPayload({ model: model.id, reasoning: { effort: "none", summary: "auto" } }, model);
      expect(opts).not.toHaveProperty("thinkingBudgets");
      if (api === "openai-responses") {
        expect(payload.thinking).toBeUndefined();
        expect(payload.reasoning).toEqual({ ...(thinking ? {} : { effort: "none" }), summary: "auto" });
      } else expect(payload.thinking).toEqual({ type: thinking ? "enabled" : "disabled" });
    }
  });

  it.each([false, true])("preserves thinking=%s on a reasoning-capable Responses model without a vendor rule", async thinking => {
    const model: Model<Api> = { ...RELAY_MODEL, id: "custom-reasoning-model", api: "openai-responses", provider: "custom", reasoning: true };
    mockStreamSimple.mockReturnValue(stream("{}"));
    const output = withRequestThinkingOverride(thinking, () => guardedStreamSimple(model, { messages: [] }));
    await output.result();
    let opts = mockStreamSimple.mock.calls.at(-1)![2] as { onPayload: (value: unknown, model: Model<Api>) => Promise<Record<string, unknown>> };
    expect((await opts.onPayload({ reasoning: { effort: "none" } }, model)).reasoning).toEqual(thinking ? {} : { effort: "none" });

    const client: LLMClient = { ...relayClient(2048), service: "custom", apiFormat: "responses", _piModel: model };
    await withRequestThinkingOverride(thinking, () => chatCompletion(client, model.id, [{ role: "user", content: "分析" }], { retry: false }));
    opts = mockStreamSimple.mock.calls.at(-1)![2];
    expect((await opts.onPayload({ reasoning: { effort: "none" } }, model)).reasoning).toEqual(thinking ? {} : { effort: "none" });
  });
});

describe("native thinking and answer boundaries", () => {
  it("reports missing protocol configuration before dispatching an original Anthropic request", async () => {
    const request = vi.fn(); vi.stubGlobal("fetch", request);
    const client = createLLMClient({ provider: "anthropic", service: "custom", model: "claude-unknown-output", baseUrl: "https://api.anthropic.com/v1", apiKey: "fixture", configSource: "studio", stream: false } as never);
    expect(client._piModel?.api).toBe("anthropic-messages");
    await expect(chatCompletion(client, client._piModel!.id, [{ role: "user", content: "分析" }], { retry: false })).rejects.toThrow(/MODEL_CONFIGURATION_MISSING.*max_tokens/);
    expect(request).not.toHaveBeenCalled();
  });

  it("requires an explicit legacy Anthropic thinking budget and preserves explicit parameters over catalog metadata", async () => {
    const request = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ content: [{ type: "text", text: "答案" }], usage: {} }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", request);
    const base = relayClient();
    const client: LLMClient = { ...base, service: "custom", provider: "anthropic", configSource: "studio", stream: false,
      _piModel: { ...RELAY_MODEL, id: "claude-sonnet-4-5", api: "anthropic-messages", baseUrl: "https://api.anthropic.com/v1", outputLimitKnown: true } };
    await expect(withRequestThinkingOverride(true, () => chatCompletion(client, client._piModel!.id, [{ role: "user", content: "分析" }], { retry: false }))).rejects.toThrow(/MODEL_CONFIGURATION_MISSING.*thinking.budget_tokens/);
    expect(request).not.toHaveBeenCalled();
    const configured = { ...client, defaults: { ...client.defaults, extra: { max_tokens: 12345, thinking: { type: "enabled", budget_tokens: 1234 } } } };
    await withRequestThinkingOverride(true, () => chatCompletion(configured, client._piModel!.id, [{ role: "user", content: "分析" }], { retry: false }));
    expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({ max_tokens: 12345, thinking: { type: "enabled", budget_tokens: 1234 } });
    await withRequestThinkingOverride(false, () => chatCompletion(client, client._piModel!.id, [{ role: "user", content: "分析" }], { retry: false }));
    expect(JSON.parse(request.mock.calls[1]![1].body).max_tokens).toBe(RELAY_MODEL.maxTokens);
  });
  it("does not turn an unknown Anthropic model's estimation fallback into an output limit", async () => {
    const request = vi.fn().mockResolvedValue(new Response(JSON.stringify({ content: [{ type: "text", text: "答案" }], usage: {} }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", request);
    const client = createLLMClient({ provider: "anthropic", service: "custom", model: "claude-unknown-output", baseUrl: "https://fixture.invalid", apiKey: "fixture", configSource: "studio", stream: false } as never);
    await chatCompletion(client, "claude-unknown-output", [{ role: "user", content: "分析" }], { retry: false });
    expect(JSON.parse(request.mock.calls[0]![1].body)).not.toHaveProperty("max_tokens");
  });
  it.each([false, true])("preserves Responses incomplete metadata without discarding content (stream=%s)", async streaming => {
    const output = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "message", content: [{ type: "output_text", text: '{"summary":"完整答案"}' }] }] };
    const body = streaming ? `data: ${JSON.stringify({ type: "response.incomplete", response: output })}\n\n` : JSON.stringify(output);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { headers: { "content-type": streaming ? "text/event-stream" : "application/json" } })));
    const client: LLMClient = { ...relayClient(), stream: streaming, service: "custom", configSource: "studio", apiFormat: "responses", _piModel: { ...RELAY_MODEL, api: "openai-responses" } };
    const response = await chatCompletion(client, "deepseek-flash", [{ role: "user", content: "分析" }], { retry: false });
    expect(response.content).toBe('{"summary":"完整答案"}');
    expect(response.finishReason).toBe("length");
  });

  it.each(["thought-only", "terminal-only", "partial-prefix", "buffered-json"])("cleans Responses terminal fallback for %s", async kind => {
    const answer = kind === "buffered-json" ? '{"summary":"完整答案"}' : "完整答案".repeat(10_000);
    const full = kind === "thought-only" ? "<think>思考</think>"
      : kind === "buffered-json" ? `<think>思考\n${answer}` : `<think>思考</think>${answer}`;
    const delta = kind === "terminal-only" ? undefined : kind === "partial-prefix" ? "<th" : full;
    const events = [
      ...(delta ? [{ type: "response.output_text.delta", delta }] : []),
      { type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text: full }] }] } },
    ];
    const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { headers: { "content-type": "text/event-stream" } })));
    const client: LLMClient = { ...relayClient(), service: "custom", configSource: "studio", apiFormat: "responses", _piModel: { ...RELAY_MODEL, api: "openai-responses" } };
    const chunks: string[] = [];
    const progress: Array<{ totalChars: number }> = [];
    const pending = chatCompletion(client, "deepseek-flash", [{ role: "user", content: "分析" }], {
      retry: false, onTextDelta: text => chunks.push(text), onStreamProgress: event => progress.push(event),
    });
    if (kind === "thought-only") await expect(pending).rejects.toBeInstanceOf(EmptyLLMResponseError);
    else expect((await pending).content).toBe(answer);
    expect(chunks.join("")).toBe(kind === "thought-only" ? "" : answer);
    expect(progress.at(-1)?.totalChars).toBe(kind === "thought-only" ? 0 : answer.length);
  });

  it.each(["separate", "inline", "unterminated-json"])("counts and emits only the answer for %s thinking", async kind => {
    const answer = kind === "unterminated-json" ? '{"summary":"完整答案"}' : "完整答案".repeat(10_000);
    const thinking = "思考内容";
    const delta = kind === "separate" ? { content: answer, reasoning_content: thinking }
      : { content: kind === "inline" ? `<think>${thinking}</think>${answer}` : `<think>${thinking}\n${answer}` };
    const body = `data: ${JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { headers: { "content-type": "text/event-stream" } })));
    const client: LLMClient = { ...relayClient(), service: "custom", configSource: "studio" };
    const chunks: string[] = [];
    const progress: Array<{ totalChars: number; reasoningDelta?: string }> = [];
    const result = await chatCompletion(client, "deepseek-flash", [{ role: "user", content: "分析" }], {
      retry: false, onTextDelta: text => chunks.push(text), onStreamProgress: event => progress.push(event),
    });
    expect(result.content).toBe(answer);
    expect(chunks.join("")).toBe(answer);
    expect(progress.at(-1)?.totalChars).toBe(answer.length);
    expect(progress.map(event => event.reasoningDelta ?? "").join("")).toBe(`${thinking}${kind === "unterminated-json" ? "\n" : ""}`);
  });

  it("keeps Anthropic thinking deltas out of answer length", async () => {
    const body = [
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "先思考" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "正式答案" } },
      { type: "message_stop" },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { headers: { "content-type": "text/event-stream" } })));
    const client: LLMClient = { ...relayClient(), provider: "anthropic", service: "custom", configSource: "studio" };
    const progress: Array<{ totalChars: number; reasoningDelta?: string }> = [];
    const response = await chatCompletion(client, "claude-test", [{ role: "user", content: "分析" }], { retry: false, onStreamProgress: event => progress.push(event) });
    expect(response.content).toBe("正式答案");
    expect(progress.at(-1)?.totalChars).toBe(4);
    expect(progress.map(event => event.reasoningDelta ?? "").join("")).toBe("先思考");
  });
});

describe("empty response recovery", () => {
  it("retries a thinking-only empty response even for callers streaming text to the UI", async () => {
    mockStreamSimple.mockReturnValueOnce(stream("")).mockReturnValueOnce(stream('{"ok":true}'));
    const deltas: string[] = [];
    const response = await chatCompletion(relayClient(), "deepseek-flash", [{ role: "user", content: "hi" }], { onTextDelta: t => deltas.push(t) });
    expect(response.content).toBe('{"ok":true}');
    expect(mockStreamSimple).toHaveBeenCalledTimes(2);
    expect(deltas).toEqual(['{"ok":true}']);
  });

  // 9-23 写第 2 章：中转站 429 七次直接判步骤失败——流式调用原来一律不重试。
  it("retries a rate-limited streaming call that has not emitted any text yet", async () => {
    vi.useFakeTimers();
    try {
      const rejected = { async *[Symbol.asyncIterator]() { throw new Error("429 Too Many Requests"); } };
      mockStreamSimple.mockReturnValueOnce(rejected).mockReturnValueOnce(stream("正文"));
      const deltas: string[] = [];
      const pending = chatCompletion(relayClient(), "deepseek-flash", [{ role: "user", content: "hi" }], { onTextDelta: t => deltas.push(t) });
      await vi.advanceTimersByTimeAsync(3500);
      expect((await pending).content).toBe("正文");
      expect(deltas).toEqual(["正文"]);
    } finally { vi.useRealTimers(); }
  });

  it("does not retry a streaming call that already emitted text", async () => {
    const broken = { async *[Symbol.asyncIterator]() {
      yield { type: "text_delta", contentIndex: 0, delta: "半截", partial: message("半截") };
      throw new Error("503 Service Unavailable");
    } };
    mockStreamSimple.mockReturnValueOnce(broken).mockReturnValueOnce(stream("不该重试"));
    await expect(chatCompletion(relayClient(), "deepseek-flash", [{ role: "user", content: "hi" }], { onTextDelta: () => undefined })).rejects.toThrow();
    expect(mockStreamSimple).toHaveBeenCalledTimes(1);
  });

  it("surfaces a typed error with usage diagnostics once retries are disabled", async () => {
    mockStreamSimple.mockReturnValue(stream(""));
    const error = await chatCompletion(relayClient(), "deepseek-flash", [{ role: "user", content: "hi" }], { retry: false }).catch(e => e);
    expect(error).toBeInstanceOf(EmptyLLMResponseError);
    expect(error.message).toContain("usage=330+809");
  });
});
