import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai/compat";
import { chatCompletion, EmptyLLMResponseError, PartialResponseError, isRetryableLLMError, type LLMClient, type StreamProgress } from "../llm/provider.js";
import { setCostRecorder, withCostContext, type CostResult } from "../llm/cost-context.js";

vi.mock("../llm/model-admission.js", () => ({
  withModelAdmission: (_provider: string, signal: AbortSignal | undefined, execute: (signal: AbortSignal | undefined) => Promise<unknown>) => execute(signal),
}));
const mocks = vi.hoisted(() => ({ stream: vi.fn(), complete: vi.fn() }));
vi.mock("@earendil-works/pi-ai/compat", async importOriginal => ({
  ...await importOriginal<typeof import("@earendil-works/pi-ai/compat")>(),
  streamSimple: (...args: unknown[]) => mocks.stream(...args),
  completeSimple: (...args: unknown[]) => mocks.complete(...args),
}));

const ANSWER = "正式正文：工具返回数据的分析结果。";
const THOUGHT = "独立思考";
const TOOL = '{"toolResult":"应保留在工具通道"}';
const REASONING_ONLY = "Upstream returned reasoning without an answer or tool call.";
const USAGE = { input: 11, output: 20, reasoning: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 31,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const MODEL: Model<Api> = { id: "test-model", name: "test-model", api: "openai-completions", provider: "openai",
  baseUrl: "https://gateway.example/v1", reasoning: false, input: ["text"], contextWindow: 128_000,
  maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

function client(stream: boolean, protocol?: "chat" | "responses" | "anthropic"): LLMClient {
  return { provider: protocol === "anthropic" ? "anthropic" : "openai", service: protocol ? "custom" : "openai",
    configSource: "studio", apiFormat: protocol === "responses" ? "responses" : "chat", stream,
    _piModel: { ...MODEL, api: protocol === "responses" ? "openai-responses" : protocol === "anthropic" ? "anthropic-messages" : "openai-completions" },
    _apiKey: "fixture", defaults: { temperature: 0.7, maxTokens: 8192, thinkingBudget: 0, extra: {} } };
}

function piMessage(content: AssistantMessage["content"], errorMessage?: string): AssistantMessage {
  return { role: "assistant", content, api: "openai-completions", provider: "openai", model: MODEL.id,
    usage: USAGE, stopReason: errorMessage ? "error" : "stop", ...(errorMessage ? { errorMessage } : {}), timestamp: Date.now() };
}
function piStream(message: AssistantMessage, events: Record<string, unknown>[] = []) {
  return { async *[Symbol.asyncIterator]() {
    yield* events;
    yield message.stopReason === "error" ? { type: "error", reason: "error", error: message }
      : { type: "done", reason: "stop", message };
  } };
}
function sse(events: unknown[]): Response {
  return new Response(events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
}
function responsesOutput() {
  return [
    { type: "reasoning", content: [{ type: "text", text: THOUGHT }] },
    { type: "function_call_output", content: [{ type: "output_text", text: TOOL }] },
    { type: "message", role: "assistant", content: [
      { type: "reasoning", text: THOUGHT }, { type: "tool_result", text: TOOL },
      { type: "output_text", text: ANSWER },
    ] },
  ];
}

beforeEach(() => { mocks.stream.mockReset(); mocks.complete.mockReset(); });
afterEach(() => { setCostRecorder(undefined); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("typed provider output boundaries", () => {
  it.each(["chat", "responses", "anthropic", "pi"] as const)("persists asynchronous formal-output deltas in stream order on %s", async protocol => {
    const first = "第一段正文。", second = "第二段正文。";
    if (protocol === "pi") {
      const message = piMessage([{ type: "text", text: first + second }]);
      mocks.stream.mockReturnValue(piStream(message, [
        { type: "text_delta", delta: first, contentIndex: 0, partial: piMessage([{ type: "text", text: first }]) },
        { type: "text_delta", delta: second, contentIndex: 0, partial: message },
      ]));
    } else vi.stubGlobal("fetch", vi.fn().mockResolvedValue(sse(protocol === "chat" ? [
      { choices: [{ delta: { content: first } }] },
      { choices: [{ delta: { content: second }, finish_reason: "stop" }] }, "[DONE]",
    ] : protocol === "responses" ? [
      { type: "response.output_text.delta", delta: first },
      { type: "response.output_text.delta", delta: second },
      { type: "response.completed", response: { status: "completed" } },
    ] : [
      { type: "content_block_delta", delta: { type: "text_delta", text: first } },
      { type: "content_block_delta", delta: { type: "text_delta", text: second } },
      { type: "message_stop" },
    ])));
    const stored: string[] = [];
    const response = await chatCompletion(client(true, protocol === "pi" ? undefined : protocol), MODEL.id,
      [{ role: "user", content: "生成" }], { retry: false, onTextDelta: async text => {
        if (text === first) await new Promise(resolve => setTimeout(resolve, 10));
        stored.push(text);
      } });
    expect(response.content).toBe(first + second);
    expect(stored).toEqual([first, second]);
  });

  it.each(["chat", "responses", "anthropic", "pi"] as const)("preserves buffered formal output but rejects a pause during durable flushing on %s", async protocol => {
    if (protocol === "pi") {
      const message = piMessage([{ type: "text", text: ANSWER }]);
      mocks.stream.mockReturnValue(piStream(message, [{ type: "text_delta", delta: ANSWER, contentIndex: 0, partial: message }]));
    } else vi.stubGlobal("fetch", vi.fn().mockResolvedValue(sse(protocol === "chat" ? [
      { choices: [{ delta: { content: ANSWER }, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 20, total_tokens: 31 } }, "[DONE]",
    ] : protocol === "responses" ? [
      { type: "response.output_text.delta", delta: ANSWER }, { type: "response.completed", response: { status: "completed", usage: { input_tokens: 11, output_tokens: 20, total_tokens: 31 } } },
    ] : [
      { type: "message_start", message: { usage: { input_tokens: 11 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: ANSWER } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } }, { type: "message_stop" },
    ])));
    const control = new AbortController(), reason = new Error("user paused during durable output flush");
    let release!: () => void, stored = "", postprocessed = false;
    const costs: CostResult[] = [];
    setCostRecorder({ start: async () => {}, gateway: async () => {}, finish: async (_id, row) => { costs.push(row); } });
    const saving = new Promise<void>(resolve => { release = resolve; });
    const onTextDelta = vi.fn(async (text: string) => { await saving; stored += text; });
    const pending = withCostContext({ runId: "buffered-pause" }, () => chatCompletion(client(true, protocol === "pi" ? undefined : protocol), MODEL.id,
      [{ role: "user", content: "生成" }], { signal: control.signal, retry: false, onTextDelta }))
      .then(response => { postprocessed = true; return { response }; }, error => ({ error }));
    await vi.waitFor(() => expect(onTextDelta).toHaveBeenCalledOnce());
    control.abort(reason); release();
    expect(await pending).toMatchObject({ error: { name: "AbortError", cause: reason,
      usage: { promptTokens: 11, completionTokens: 20 }, finishReason: protocol === "anthropic" ? "end_turn" : protocol === "responses" ? "completed" : "stop" } });
    expect(stored).toBe(ANSWER);
    expect(postprocessed).toBe(false);
    expect(costs).toEqual([expect.objectContaining({ status: "succeeded", usage: expect.objectContaining({ promptTokens: 11, completionTokens: 20 }) })]);
    expect(protocol === "pi" ? mocks.stream : globalThis.fetch).toHaveBeenCalledOnce();
  });

  it.each(["chat", "responses", "anthropic", "pi"] as const)("preserves a local formal-output sink failure without upstream retry on %s", async protocol => {
    const storageError = new Error("S3 putFile failed: 503 Service Unavailable");
    const fetchMock = vi.fn().mockImplementation(async () => sse(protocol === "chat" ? [
      { choices: [{ delta: { content: ANSWER }, finish_reason: "stop" }] }, "[DONE]",
    ] : protocol === "responses" ? [
      { type: "response.output_text.delta", delta: ANSWER }, { type: "response.completed", response: { status: "completed" } },
    ] : [
      { type: "content_block_delta", delta: { type: "text_delta", text: ANSWER } }, { type: "message_stop" },
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const message = piMessage([{ type: "text", text: ANSWER }]);
    mocks.stream.mockImplementation(() => piStream(message, [{ type: "text_delta", delta: ANSWER, contentIndex: 0, partial: message }]));
    const result = await chatCompletion(client(true, protocol === "pi" ? undefined : protocol), MODEL.id, [{ role: "user", content: "生成" }],
      { onTextDelta: async () => { throw storageError; } }).catch(error => error);
    expect(result).not.toBeInstanceOf(PartialResponseError);
    expect(result.cause).toBe(storageError);
    expect(isRetryableLLMError(result)).toBe(false);
    expect(protocol === "pi" ? mocks.stream : fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["chat", "responses", "anthropic", "pi"] as const)("awaits durable formal deltas on %s before returning an interrupted stream", async protocol => {
    const partial = "未完成但必须保留的正式输出";
    if (protocol === "pi") {
      const message = piMessage([{ type: "thinking", thinking: THOUGHT }, { type: "text", text: partial }]);
      mocks.stream.mockReturnValue({ async *[Symbol.asyncIterator]() {
        yield { type: "thinking_delta", delta: THOUGHT, contentIndex: 0, partial: message };
        yield { type: "text_delta", delta: partial, contentIndex: 1, partial: message };
        throw new Error("stream interrupted");
      } });
    } else vi.stubGlobal("fetch", vi.fn().mockResolvedValue(sse(protocol === "chat" ? [
      { choices: [{ delta: { reasoning_content: THOUGHT } }] }, { choices: [{ delta: { content: partial } }] },
    ] : protocol === "responses" ? [
      { type: "response.reasoning_text.delta", delta: THOUGHT }, { type: "response.output_text.delta", delta: partial },
    ] : [
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: THOUGHT } },
      { type: "content_block_delta", delta: { type: "text_delta", text: partial } },
    ])));
    let release!: () => void;
    const saving = new Promise<void>(resolve => { release = resolve; });
    const stored: string[] = [];
    const onTextDelta = vi.fn(async (text: string) => { await saving; stored.push(text); });
    let settled = false;
    const outcome = chatCompletion(client(true, protocol === "pi" ? undefined : protocol), MODEL.id,
      [{ role: "user", content: "生成" }], { retry: false, onTextDelta })
      .then(response => ({ response }), error => ({ error })).finally(() => { settled = true; });
    await vi.waitFor(() => expect(onTextDelta).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    expect(stored).toEqual([]);
    release();
    const result = await outcome;
    expect(result).toMatchObject({ error: expect.any(PartialResponseError) });
    expect(stored.join("")).toBe(partial);
    expect(onTextDelta).toHaveBeenCalledOnce();
  });

  it.each([false, true])("keeps native Chat typed reasoning and tool parts out of content (stream=%s)", async stream => {
    const content = [{ type: "reasoning", text: THOUGHT }, { type: "tool_result", text: TOOL }, { type: "text", text: ANSWER }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(stream
      ? sse([{ choices: [{ delta: { content, reasoning_content: THOUGHT }, finish_reason: "stop" }] }, "[DONE]"])
      : new Response(JSON.stringify({ choices: [{ message: { content } }], usage: {} }))));
    const chunks: string[] = [];
    const result = await chatCompletion(client(stream, "chat"), MODEL.id, [{ role: "user", content: "分析工具结果" }],
      { retry: false, onTextDelta: text => chunks.push(text) });
    expect(result.content).toBe(ANSWER);
    if (stream) expect(chunks.join("")).toBe(ANSWER);
  });

  it.each([false, true])("extracts native Responses assistant output_text only (stream=%s)", async stream => {
    const response = { status: "completed", output: responsesOutput(), usage: { input_tokens: 11, output_tokens: 20,
      output_tokens_details: { reasoning_tokens: 15 }, total_tokens: 31 } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(stream ? sse([{ type: "response.completed", response }])
      : new Response(JSON.stringify(response))));
    const chunks: string[] = [];
    const progress: StreamProgress[] = [];
    const result = await chatCompletion(client(stream, "responses"), MODEL.id, [{ role: "user", content: "分析工具结果" }],
      { retry: false, onTextDelta: text => chunks.push(text), onStreamProgress: event => progress.push(event) });
    expect(result.content).toBe(ANSWER);
    expect(result.usage.completionTokens).toBe(20);
    expect(result.usage.reasoningTokens).toBe(15);
    if (stream) {
      expect(chunks.join("")).toBe(ANSWER);
      expect(progress.at(-1)?.totalChars).toBe(ANSWER.length);
    }
  });

  it.each([false, true])("extracts native Anthropic text blocks only (stream=%s)", async stream => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(stream ? sse([
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: THOUGHT } },
      { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: TOOL } },
      { type: "content_block_delta", delta: { type: "text_delta", text: ANSWER } }, { type: "message_stop" },
    ]) : new Response(JSON.stringify({ content: [
      { type: "thinking", thinking: THOUGHT, text: THOUGHT }, { type: "tool_result", content: TOOL, text: TOOL },
      { type: "text", text: ANSWER },
    ], usage: {} }))));
    const result = await chatCompletion(client(stream, "anthropic"), MODEL.id, [{ role: "user", content: "分析工具结果" }], { retry: false });
    expect(result.content).toBe(ANSWER);
  });

  it.each(["response.reasoning_text.delta", "response.reasoning_summary_text.delta"])("routes native %s separately from answer length", async type => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(sse([
      { type, delta: THOUGHT }, { type: "response.output_text.delta", delta: ANSWER },
      { type: "response.completed", response: { status: "completed", output: responsesOutput() } },
    ])));
    const chunks: string[] = [];
    const progress: StreamProgress[] = [];
    const result = await chatCompletion(client(true, "responses"), MODEL.id, [{ role: "user", content: "分析" }],
      { retry: false, onTextDelta: text => chunks.push(text), onStreamProgress: event => progress.push(event) });
    expect(result.content).toBe(ANSWER);
    expect(chunks.join("")).toBe(ANSWER);
    expect(progress.map(event => event.reasoningDelta ?? "").join("")).toBe(THOUGHT);
    expect(progress.at(-1)?.totalChars).toBe(ANSWER.length);
  });

  it.each([false, true])("does not accept Responses reasoning/tool output as an answer (stream=%s)", async stream => {
    const response = { status: "completed", output: responsesOutput().slice(0, 2) };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(stream ? sse([{ type: "response.completed", response }])
      : new Response(JSON.stringify(response))));
    await expect(chatCompletion(client(stream, "responses"), MODEL.id, [{ role: "user", content: "分析" }], { retry: false }))
      .rejects.toBeInstanceOf(EmptyLLMResponseError);
  });

  it.each([false, true])("keeps Pi text, thinking and tool-call arguments separate (stream=%s)", async stream => {
    const message = piMessage([{ type: "thinking", thinking: THOUGHT },
      { type: "toolCall", id: "tool-1", name: "read", arguments: { result: TOOL } }, { type: "text", text: ANSWER }]);
    mocks.complete.mockResolvedValue(message);
    mocks.stream.mockReturnValue(piStream(message, [
      { type: "thinking_delta", delta: THOUGHT, contentIndex: 0, partial: message },
      { type: "toolcall_delta", delta: TOOL, contentIndex: 1, partial: message },
      { type: "text_delta", delta: ANSWER, contentIndex: 2, partial: message },
    ]));
    const result = await chatCompletion(client(stream), MODEL.id, [{ role: "user", content: "分析工具结果" }], { retry: false });
    expect(result.content).toBe(ANSWER);
    expect(result.usage.completionTokens).toBe(20);
    expect(result.usage.reasoningTokens).toBe(15);
    expect(message.content[1]).toEqual({ type: "toolCall", id: "tool-1", name: "read", arguments: { result: TOOL } });
  });
});

describe("reasoning-only upstream error recovery", () => {
  it.each([false, true])("reuses empty-answer recovery for Pi terminal errors (stream=%s)", async stream => {
    vi.useFakeTimers();
    const failed = piMessage([{ type: "thinking", thinking: THOUGHT }], REASONING_ONLY);
    const answer = piMessage([{ type: "text", text: ANSWER }]);
    mocks.complete.mockResolvedValueOnce(failed).mockResolvedValueOnce(answer);
    mocks.stream.mockReturnValueOnce(piStream(failed, [{ type: "thinking_delta", delta: THOUGHT, contentIndex: 0, partial: failed }]))
      .mockReturnValueOnce(piStream(answer, [{ type: "text_delta", delta: ANSWER, contentIndex: 0, partial: answer }]));
    const chunks: string[] = [];
    const pending = chatCompletion(client(stream), MODEL.id, [{ role: "user", content: "分析" }], { onTextDelta: text => chunks.push(text) });
    const observed = pending.then(result => ({ result }), error => ({ error }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await observed).toMatchObject({ result: { content: ANSWER } });
    expect(stream ? mocks.stream : mocks.complete).toHaveBeenCalledTimes(2);
    expect(chunks.join("")).toBe(stream ? ANSWER : "");
  });

  it("reuses empty-answer recovery for the exact gateway HTTP error before text is emitted", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: REASONING_ONLY } }), { status: 500 }))
      .mockResolvedValueOnce(sse([{ choices: [{ delta: { content: ANSWER }, finish_reason: "stop" }] }, "[DONE]"]));
    vi.stubGlobal("fetch", fetchMock);
    const chunks: string[] = [];
    const pending = chatCompletion(client(true, "chat"), MODEL.id, [{ role: "user", content: "分析" }], { onTextDelta: text => chunks.push(text) });
    const observed = pending.then(result => ({ result }), error => ({ error }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await observed).toMatchObject({ result: { content: ANSWER } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(chunks.join("")).toBe(ANSWER);
  });

  it.each([401, 403].flatMap(status => (["chat", "responses", "anthropic"] as const).map(protocol => ({ status, protocol }))))(
    "preserves native $protocol HTTP $status even if its body contains the reasoning-only message", async ({ status, protocol }) => {
      vi.useFakeTimers();
      const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ error: { message: REASONING_ONLY } }), { status }));
      vi.stubGlobal("fetch", fetchMock);
      const pending = chatCompletion(client(true, protocol), MODEL.id, [{ role: "user", content: "分析" }], { onTextDelta: () => undefined });
      const observed = pending.then(result => result, error => error);
      await vi.advanceTimersByTimeAsync(3000);
      const error = await observed;
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(EmptyLLMResponseError);
      expect(error.message).toContain(String(status));
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it.each([401, 403].flatMap(status => [false, true].map(stream => ({ status, stream }))))(
    "preserves Pi $status in a reasoning-only error message (stream=$stream)", async ({ status, stream }) => {
      vi.useFakeTimers();
      const errorMessage = `${status} ${status === 401 ? "Unauthorized" : "Forbidden"}: ${REASONING_ONLY}`;
      const failed = piMessage([{ type: "thinking", thinking: THOUGHT }], errorMessage);
      mocks.complete.mockResolvedValue(failed);
      mocks.stream.mockImplementation(() => piStream(failed));
      const pending = chatCompletion(client(stream), MODEL.id, [{ role: "user", content: "分析" }], { onTextDelta: () => undefined });
      const observed = pending.then(result => result, error => error);
      await vi.advanceTimersByTimeAsync(3000);
      const error = await observed;
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(EmptyLLMResponseError);
      expect(error.message).toContain(String(status));
      expect(stream ? mocks.stream : mocks.complete).toHaveBeenCalledOnce();
    },
  );

  it.each(["401 Unauthorized", "500 Internal Server Error", "tool-call"])("preserves %s as an error instead of treating it as a pure thinking answer", async kind => {
    const content: AssistantMessage["content"] = [{ type: "thinking", thinking: THOUGHT }];
    if (kind === "tool-call") content.push({ type: "toolCall", id: "tool-1", name: "read", arguments: {} });
    const errorMessage = kind === "tool-call" ? REASONING_ONLY : kind;
    mocks.stream.mockReturnValue(piStream(piMessage(content, errorMessage)));
    const error = await chatCompletion(client(true), MODEL.id, [{ role: "user", content: "分析" }], { retry: false }).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(EmptyLLMResponseError);
    expect(error.message).toContain(errorMessage);
    expect(mocks.stream).toHaveBeenCalledOnce();
  });
});
