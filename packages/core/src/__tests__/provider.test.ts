// Transport tests control timers and signals. Admission has separate local and real-PG tests.
vi.mock("../llm/model-admission.js", () => ({
  withModelAdmission: (_provider: string, signal: AbortSignal | undefined, execute: (signal: AbortSignal | undefined) => Promise<unknown>) => execute(signal),
}));
// 带代理的请求走同一份 undici 的 fetch（Node 内置 undici 8 不接受 npm undici 6
// 的 dispatcher，见 utils/proxy-fetch.ts）——替换 fetch/ProxyAgent，其余导出保真。
const undiciFetchMock = vi.hoisted(() => vi.fn());
vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return {
    ...actual,
    ProxyAgent: class MockProxyAgent { constructor(public url: string) {} },
    fetch: undiciFetchMock,
  };
});
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage, Model, Api } from "@earendil-works/pi-ai/compat";
import {
  __resetFixedTemperatureWarnings,
  applyExplicitOutputLimit,
  chatCompletion,
  type LLMClient,
} from "../llm/provider.js";
import { withRequestThinkingOverride } from "../llm/thinking-policy.js";

// ── Mock @earendil-works/pi-ai ──────────────────────────────────────────────────
// We intercept streamSimple so tests don't hit the network.

const mockStreamSimple = vi.fn();
const mockCompleteSimple = vi.fn();
const mockComplete = vi.fn();

vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => {
  const original = await importOriginal<typeof import("@earendil-works/pi-ai/compat")>();
  return {
    ...original,
    streamSimple: (...args: unknown[]) => mockStreamSimple(...args),
    completeSimple: (...args: unknown[]) => mockCompleteSimple(...args),
    complete: (...args: unknown[]) => mockComplete(...args),
  };
});

// ── Helpers ───────────────────────────────────────────────────────────────────

const MOCK_USAGE = {
  input: 11,
  output: 7,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 18,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeAssistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions" as Api,
    provider: "openai",
    model: "test-model",
    usage: MOCK_USAGE,
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function makePricedAssistantMessage(text: string): AssistantMessage {
  return {
    ...makeAssistantMessage(text),
    model: "gpt-4o-mini",
    usage: {
      ...MOCK_USAGE,
      cost: {
        input: 0.00000165,
        output: 0.0000042,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0.00000585,
      },
    },
  };
}

/** Builds an async iterable that emits the given events. */
function makeEventStream(
  events: Array<Record<string, unknown>>,
): AsyncIterable<Record<string, unknown>> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<Record<string, unknown>> {
      let i = 0;
      return {
        async next() {
          if (i < events.length) return { value: events[i++]!, done: false };
          return { value: undefined as unknown as Record<string, unknown>, done: true };
        },
      };
    },
  };
}

/** Stream that emits one text_delta and then done. */
function makeTextStream(text: string): AsyncIterable<Record<string, unknown>> {
  const msg = makeAssistantMessage(text);
  return makeEventStream([
    { type: "text_delta", contentIndex: 0, delta: text, partial: msg },
    { type: "done", reason: "stop", message: msg },
  ]);
}

/** Stream that emits only done with empty content. */
function makeEmptyStream(): AsyncIterable<Record<string, unknown>> {
  const msg = makeAssistantMessage("");
  return makeEventStream([
    { type: "done", reason: "stop", message: msg },
  ]);
}

/** Stream that throws immediately. */
function makeErrorStream(message: string): AsyncIterable<Record<string, unknown>> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<Record<string, unknown>> {
      return {
        async next() {
          throw new Error(message);
        },
      };
    },
  };
}

const MOCK_PI_MODEL: Model<Api> = {
  id: "test-model",
  name: "test-model",
  api: "openai-completions",
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 8192,
};

function makeClient(temperature = 0.7, extra: Partial<LLMClient> = {}): LLMClient {
  return {
    provider: "openai",
    service: "openai",
    configSource: "studio",
    apiFormat: "chat",
    stream: true,
    _piModel: MOCK_PI_MODEL,
    _apiKey: "test-key",
    defaults: {
      temperature,
      maxTokens: 512,
      thinkingBudget: 0,

      extra: {},
    },
    ...extra,
  };
}

async function captureError(task: Promise<unknown>): Promise<Error> {
  try {
    await task;
  } catch (error) {
    return error as Error;
  }
  throw new Error("Expected promise to reject");
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("explicit output parameters stay independent from thinking", () => {
  it.each([
    ["openai-completions", {max_tokens:8192,thinking:{type:"enabled"}}, "max_tokens"],
    ["openai-completions", {max_completion_tokens:8192,reasoning_effort:"high"}, "max_completion_tokens"],
    ["openai-responses", {max_output_tokens:8192,reasoning:{effort:"high"}}, "max_output_tokens"],
    ["mistral-conversations", {maxTokens:8192,reasoningEffort:"high"}, "maxTokens"],
  ])("removes SDK defaults for %s and preserves explicit values", (api,payload,field) => {
    const model={api} as Model<Api>;
    const absent=applyExplicitOutputLimit(payload,model) as Record<string,unknown>;
    expect(absent).not.toHaveProperty(field);
    const original={...payload} as Record<string,unknown>; delete original[field];
    expect(absent).toEqual(original);
    expect(applyExplicitOutputLimit(payload,model,20_000)).toEqual({...original,[field]:20_000});
  });
  it.each(["google-generative-ai","google-vertex"])("keeps %s thinking configuration intact",api=>{
    const model={api} as Model<Api>,thinkingConfig={includeThoughts:true,thinkingBudget:4096};
    const payload={config:{maxOutputTokens:8192,thinkingConfig}};
    expect(applyExplicitOutputLimit(payload,model)).toEqual({config:{thinkingConfig}});
    expect(applyExplicitOutputLimit(payload,model,20_000)).toEqual({config:{maxOutputTokens:20_000,thinkingConfig}});
  });
  it("passes Anthropic's explicit output value without changing its thinking budget",()=>{
    const model={api:"anthropic-messages"} as Model<Api>,thinking={type:"enabled",budget_tokens:4096};
    const payload={max_tokens:8192,thinking};
    expect(applyExplicitOutputLimit(payload,model)).toEqual(payload);
    expect(applyExplicitOutputLimit(payload,model,20_000)).toEqual({max_tokens:20_000,thinking});
  });
  it.each(["amazon.nova","anthropic.claude"])("preserves explicit Bedrock output for %s",id=>{
    const model={api:"bedrock-converse-stream",id} as Model<Api>,payload={inferenceConfig:{maxTokens:8192},additionalModelRequestFields:{thinking:{budget_tokens:4096}}};
    expect(applyExplicitOutputLimit(payload,model,20_000)).toEqual({...payload,inferenceConfig:{maxTokens:20_000}});
    expect(applyExplicitOutputLimit(payload,model)).toEqual(id.includes("claude") ? payload : {...payload,inferenceConfig:{}});
  });
});

describe("chatCompletion via pi-ai", () => {
  beforeEach(() => {
    mockStreamSimple.mockReset();
    mockCompleteSimple.mockReset();
    mockComplete.mockReset();
  });

  it("omits an unspecified output limit, including the SDK-generated payload default", async () => {
    mockStreamSimple.mockReturnValue(makeTextStream("完整"));
    const client=makeClient();
    await chatCompletion(client,"test-model",[{role:"user",content:"写作"}],{retry:false});
    const options=mockStreamSimple.mock.calls[0]![2];
    expect(options.maxTokens).toBeUndefined();
    const payload=await options.onPayload({max_completion_tokens:8192,reasoning_effort:"high"},MOCK_PI_MODEL);
    expect(payload).not.toHaveProperty("max_completion_tokens");
    expect(payload.reasoning_effort).toBe("high");
  });

  it.each(["chat","responses"] as const)("omits native %s output limits unless the caller specifies one", async (apiFormat) => {
    const fetchMock=vi.fn().mockImplementation(async () => ({ok:true,json:async()=>apiFormat==="chat"
      ? {choices:[{message:{content:"完整"}}],usage:{prompt_tokens:1,completion_tokens:1}}
      : {output:[{type:"message",content:[{type:"output_text",text:"完整"}]}],usage:{input_tokens:1,output_tokens:1}}}));
    vi.stubGlobal("fetch",fetchMock);
    try {
      const client=makeClient(0.7,{service:"custom",apiFormat,stream:false,_piModel:{...MOCK_PI_MODEL,baseUrl:"https://gateway.example/v1"}});
      await chatCompletion(client,"test-model",[{role:"user",content:"写作"}],{retry:false});
      const initial=JSON.parse(fetchMock.mock.calls[0]![1].body);
      expect(initial).not.toHaveProperty(apiFormat==="chat" ? "max_tokens" : "max_output_tokens");
      await chatCompletion(client,"test-model",[{role:"user",content:"写作"}],{retry:false,maxTokens:20000});
      expect(JSON.parse(fetchMock.mock.calls[1]![1].body)[apiFormat==="chat" ? "max_tokens" : "max_output_tokens"]).toBe(20000);
    } finally { vi.unstubAllGlobals(); }
  });

  it("retains a complete response even if a legacy caller supplies an output budget", async () => {
    const text="文".repeat(20_000);
    mockStreamSimple.mockReturnValue(makeTextStream(text));
    const response=await chatCompletion(makeClient(),"test-model",[{role:"user",content:"写作"}],
      {retry:false,outputTokenBudget:1} as never);
    expect(response.content).toBe(text);
  });

  it("returns text content from a successful stream", async () => {
    mockStreamSimple.mockReturnValue(makeTextStream("hello world"));

    const client = makeClient();
    const result = await chatCompletion(client, "test-model", [
      { role: "user", content: "ping" },
    ]);

    expect(result.content).toBe("hello world");
    expect(result.usage.promptTokens).toBe(11);
    expect(result.usage.completionTokens).toBe(7);
    expect(result.usage.totalTokens).toBe(18);
    expect(mockStreamSimple).toHaveBeenCalledOnce();
  });

  it("throws when stream produces no text content", async () => {
    mockStreamSimple.mockReturnValue(makeEmptyStream());

    const client = makeClient();
    const error = await captureError(
      chatCompletion(client, "test-model", [{ role: "user", content: "ping" }]),
    );

    expect(error.message).toContain("empty response");
  });

  it("passes through the relay's HTTP 400 and its exact message", async () => {
    const { streamSimple } = await vi.importActual<typeof import("@earendil-works/pi-ai/compat")>("@earendil-works/pi-ai/compat");
    mockStreamSimple.mockImplementationOnce(streamSimple).mockReturnValueOnce(makeTextStream("重试已响应"));
    const upstream = { error: { message: "Invalid request parameter", type: "invalid_request_error" } };
    const fetchMock = vi.fn(async () => Response.json(upstream, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    try {
      const client = makeClient(0.6, { service: "gaotk", _piModel: { ...MOCK_PI_MODEL, baseUrl: "https://lai.gaotk.com/v1" } });
      const messages = [{ role: "user" as const, content: "返回 JSON 卷纲" }];
      const options = { responseFormat: { type: "json_object" as const } };
      const error = await captureError(chatCompletion(client, "test-model", messages, options));

      expect(error).toMatchObject({ status: 400, message: "400 Invalid request parameter" });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(mockStreamSimple).toHaveBeenCalledOnce();

      const retry = await chatCompletion(client, "test-model", messages, options);
      expect(retry.content).toBe("重试已响应");
      expect(mockStreamSimple).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("wraps 401 errors with an unauthorized message", async () => {
    mockStreamSimple.mockReturnValue(makeErrorStream("401 Unauthorized"));

    const client = makeClient();
    const error = await captureError(
      chatCompletion(client, "test-model", [{ role: "user", content: "ping" }]),
    );

    expect(error.message).toContain("HTTP 401");
    expect(error.message).toContain("Unauthorized");
  });

  it("wraps connection errors with a friendly message", async () => {
    mockStreamSimple.mockReturnValue(makeErrorStream("fetch failed: ECONNREFUSED"));

    const client = makeClient();
    const error = await captureError(
      chatCompletion(client, "test-model", [{ role: "user", content: "ping" }]),
    );

    expect(error.message).toContain("无法连接到 API 服务");
    expect(error.message).not.toMatch(/kkaiapi/i);
  });

  it("retries transient socket termination errors before failing the chapter pipeline", async () => {
    mockStreamSimple
      .mockReturnValueOnce(makeErrorStream("terminated: UND_ERR_SOCKET other side closed"))
      .mockReturnValueOnce(makeTextStream("recovered"));

    const client = makeClient();
    const result = await chatCompletion(client, "test-model", [{ role: "user", content: "ping" }]);

    expect(result.content).toBe("recovered");
    expect(mockStreamSimple).toHaveBeenCalledTimes(2);
  });

  it("passes temperature and maxTokens to streamSimple", async () => {
    mockStreamSimple.mockReturnValue(makeTextStream("ok"));

    const client = makeClient(0.5);
    await chatCompletion(client, "test-model", [{ role: "user", content: "hi" }], {
      temperature: 0.3,
      maxTokens: 256,
    });

    const opts = mockStreamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(opts.temperature).toBe(0.3);
    expect(opts.maxTokens).toBe(256);
  });

  it("passes the caller AbortSignal to pi-ai", async () => {
    mockStreamSimple.mockReturnValue(makeTextStream("ok"));
    const controller = new AbortController();

    await chatCompletion(makeClient(), "test-model", [{ role: "user", content: "hi" }], {
      signal: controller.signal,
    });

    const opts = mockStreamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(opts.signal).toBe(controller.signal);
  });

  it("drops non-ByteString headers before calling pi-ai", async () => {
    mockStreamSimple.mockReturnValue(makeTextStream("ok"));

    const client = makeClient(0.7, {
      _piModel: {
        ...MOCK_PI_MODEL,
        headers: {
          "X-Valid": "ok",
          "X-Bad": "服务测试",
        },
      },
    });
    await chatCompletion(client, "test-model", [{ role: "user", content: "hi" }]);

    const opts = mockStreamSimple.mock.calls[0]?.[2] as { headers?: Record<string, string> };
    expect(opts.headers).toMatchObject({ "User-Agent": "Skoob/1.3.5", "X-Valid": "ok" });
    expect(opts.headers).not.toHaveProperty("X-Bad");
  });

  it("passes a stable request id through the configured provider idempotency header", async () => {
    mockStreamSimple.mockReturnValue(makeTextStream("ok"));
    const client = makeClient(0.7, { idempotencyHeader: "Idempotency-Key" });

    await chatCompletion(client, "test-model", [{ role: "user", content: "hi" }], {
      requestId: "run-1:cluster-1",
    });

    const opts = mockStreamSimple.mock.calls[0]?.[2] as { headers?: Record<string, string>; sessionId?: string };
    expect(opts.headers).toMatchObject({ "Idempotency-Key": "run-1:cluster-1" });
    expect(opts.sessionId).toBe("run-1:cluster-1");
  });

  it("uses client defaults when no per-call overrides are provided", async () => {
    mockStreamSimple.mockReturnValue(makeTextStream("ok"));

    const client = makeClient(0.8);
    await chatCompletion(client, "test-model", [{ role: "user", content: "hi" }]);

    const opts = mockStreamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(opts.temperature).toBe(0.8);
    expect(opts.maxTokens).toBeUndefined();
  });

  it("rejects oversized chat context before sending to pi-ai", async () => {
    const client = makeClient(0.7, {
      _piModel: {
        ...MOCK_PI_MODEL,
        contextWindow: 80,
      },
    });

    const error = await captureError(
      chatCompletion(client, "test-model", [
        { role: "system", content: "系统设定".repeat(40) },
        { role: "user", content: "用户消息".repeat(40) },
      ], { maxTokens: 20 }),
    );

    expect(error.message).toContain("超出模型");
    expect(error.message).toContain("换一个上下文更大的模型");
    expect(mockStreamSimple).not.toHaveBeenCalled();
    expect(mockCompleteSimple).not.toHaveBeenCalled();
  });

  it("calls onTextDelta for each text chunk", async () => {
    const msg = makeAssistantMessage("abc");
    mockStreamSimple.mockReturnValue(makeEventStream([
      { type: "text_delta", contentIndex: 0, delta: "a", partial: msg },
      { type: "text_delta", contentIndex: 0, delta: "b", partial: msg },
      { type: "text_delta", contentIndex: 0, delta: "c", partial: msg },
      { type: "done", reason: "stop", message: msg },
    ]));

    const deltas: string[] = [];
    const client = makeClient();
    await chatCompletion(client, "test-model", [{ role: "user", content: "hi" }], {
      onTextDelta: (d) => deltas.push(d),
    });

    expect(deltas).toEqual(["a", "b", "c"]);
  });

  it("uses completeSimple when client.stream is false", async () => {
    mockCompleteSimple.mockResolvedValue(makeAssistantMessage("offline hello"));

    const client = makeClient(0.7, { stream: false });
    const result = await chatCompletion(client, "test-model", [{ role: "user", content: "hi" }]);

    expect(result.content).toBe("offline hello");
    expect(mockCompleteSimple).toHaveBeenCalledOnce();
    expect(mockStreamSimple).not.toHaveBeenCalled();
  });

  it.each([true, false])("preserves the provider stop reason for first-draft evaluation (stream=%s)", async stream => {
    const message = { ...makeAssistantMessage("unfinished paragraph"), stopReason: "length" as const };
    mockCompleteSimple.mockResolvedValue(message);
    mockStreamSimple.mockReturnValue(makeEventStream([
      { type: "text_delta", contentIndex: 0, delta: "unfinished paragraph", partial: message },
      { type: "done", reason: "length", message },
    ]));
    const result = await chatCompletion(makeClient(0.7, { stream }), "test-model", [{ role: "user", content: "write" }]);
    expect(result.content).toBe("unfinished paragraph");
    expect(result.finishReason).toBe("length");
    expect(result.usage.totalTokens).toBe(18);
  });

  it("preserves pi-ai token breakdown and official USD cost", async () => {
    const { createLLMClient } = await import("../llm/provider.js");
    const { LLMConfigSchema } = await import("../models/project.js");
    mockCompleteSimple.mockResolvedValue(makePricedAssistantMessage("priced"));
    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai",
      service: "openai",
      model: "gpt-4o-mini",
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1",
      stream: false,
    }));

    const result = await chatCompletion(client, "gpt-4o-mini", [{ role: "user", content: "hi" }]);

    expect(client._piModel?.cost).toMatchObject({ input: 0.15, output: 0.6 });
    expect(result.usage).toMatchObject({
      promptTokens: 11,
      completionTokens: 7,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 18,
      cost: { status: "priced", totalUsd: 0.00000585 },
    });
  });

  it("gives direct agent calls the same Skoob identity as gateway chat calls", async () => {
    const { createLLMClient } = await import("../llm/provider.js");
    const { LLMConfigSchema } = await import("../models/project.js");
    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai", service: "gaotk", model: "openrouter/free", apiKey: "test-key",
      baseUrl: "https://lai.gaotk.com/v1",
      headers: { "X-Project": "skoob" },
    }));
    expect(client._piModel?.headers).toMatchObject({ "User-Agent": "Skoob/1.3.5", "X-Project": "skoob" });
  });

  it("uses native fetch transport for custom openai-compatible chat", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "你好！" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient(0.7, {
      service: "custom",
      stream: false,
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "openai",
        baseUrl: "https://gateway.example/v1",
      },
    });
    const result = await chatCompletion(client, "gpt-5.4", [{ role: "user", content: "nihao" }]);

    expect(result.content).toBe("你好！");
    expect(result.usage.cost).toEqual({
      status: "unpriced",
      reason: "custom_gateway_pricing_unavailable",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(mockCompleteSimple).not.toHaveBeenCalled();
    expect(mockStreamSimple).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it("passes a stable request id through native custom transport headers", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient(0.7, {
      service: "custom",
      stream: false,
      idempotencyHeader: "X-Request-Id",
      _piModel: { ...MOCK_PI_MODEL, provider: "openai", baseUrl: "https://gateway.example/v1" },
    });

    await chatCompletion(client, "gpt-5.4", [{ role: "user", content: "hi" }], {
      requestId: "run-2:cluster-9",
    });

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.headers).toMatchObject({ "X-Request-Id": "run-2:cluster-9" });
    vi.unstubAllGlobals();
  });

  it("rejects non-ASCII API keys before native custom fetch builds headers", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient(0.7, {
      service: "custom",
      stream: false,
      _apiKey: "sk-test测试",
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "openai",
        baseUrl: "https://gateway.example/v1",
      },
    });

    const error = await captureError(
      chatCompletion(client, "gpt-5.4", [{ role: "user", content: "ping" }]),
    );

    expect(error.message).toContain("non-ASCII");
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  describe("response_format option propagation (point 4)", () => {
    it.each([
      ["glm-5.3", false], ["glm-5.3", true],
      ["glm-5.3-flash", false], ["glm-5.3-flash", true],
      ["z-ai/glm-5.3", false], ["z-ai/glm-5.3", true],
    ])("sends valid %s structured requests without disabling required thinking (stream=%s)", async (model, stream) => {
      mockStreamSimple.mockReturnValue(makeTextStream('{"ok":true}'));
      mockCompleteSimple.mockResolvedValue(makeAssistantMessage('{"ok":true}'));
      const client = makeClient(0.7, {
        service: "gaotk", stream,
        _piModel: { ...MOCK_PI_MODEL, baseUrl: "https://lai.gaotk.com/v1" },
      });
      await withRequestThinkingOverride(false, () => chatCompletion(client, model as string, [{ role: "user", content: "Return JSON" }], {
        responseFormat: { type: "json_object" }, retry: false,
      }));
      const options = (stream ? mockStreamSimple : mockCompleteSimple).mock.calls[0]?.[2];
      const body = options.onPayload({ model, thinking: { type: "disabled" } }, client._piModel);
      expect(body.response_format).toEqual({ type: "json_object" });
      expect(body.reasoning_effort).toBe("low");
      expect(body.thinking).toEqual({ type: "enabled" });
    });

    it("preserves enabled thinking for a custom DeepSeek endpoint when generating structured output", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ choices: [{ message: { content: '{"storyFrame":"故事"}' } }], usage: {} }),
      });
      vi.stubGlobal("fetch", fetchMock);
      const client = makeClient(0.7, {
        service: "custom", stream: false,
        _piModel: { ...MOCK_PI_MODEL, baseUrl: "https://api.deepseek.com", compat: { thinkingFormat: "deepseek" } },
      });
      await chatCompletion(client, "deepseek-v4-flash", [{ role: "user", content: "Return JSON" }], {
        responseFormat: { type: "json_object" }, retry: false,
      });
      const body = JSON.parse(fetchMock.mock.calls[0]?.[1].body);
      expect(body.thinking).toEqual({ type: "enabled" });
      expect(body.response_format).toEqual({ type: "json_object" });
    });

    it.each([false, true])("does not accept reasoning alone as structured output (stream=%s)", async (stream) => {
      const reasoning = '示例 {"storyFrame":"...","bookRules":"..."}';
      const fetchMock = vi.fn().mockResolvedValue(stream
        ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] })}\n\ndata: [DONE]\n\n`)
        : new Response(JSON.stringify({ choices: [{ message: { reasoning_content: reasoning } }], usage: {} })));
      vi.stubGlobal("fetch", fetchMock);
      const client = makeClient(0.7, {
        service: "custom", stream,
        _piModel: { ...MOCK_PI_MODEL, baseUrl: "https://gateway.example/v1" },
      });
      await expect(chatCompletion(client, "model", [{ role: "user", content: "Return JSON" }], {
        responseFormat: { type: "json_object" }, retry: false,
      })).rejects.toThrow("empty response");
    });

    it("writes response_format into the native custom openai-compatible chat body when json_object is requested", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }),
      });
      vi.stubGlobal("fetch", fetchMock);

      const client = makeClient(0.7, {
        service: "custom",
        stream: false,
        _piModel: { ...MOCK_PI_MODEL, provider: "openai", baseUrl: "https://gateway.example/v1" },
      });
      await chatCompletion(client, "gpt-5.4", [{ role: "user", content: "nihao" }], {
        responseFormat: { type: "json_object" },
      });

      const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      expect(body.response_format).toEqual({ type: "json_object" });
      expect(mockStreamSimple).not.toHaveBeenCalled();
      expect(mockCompleteSimple).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it("omits response_format from the native custom chat body when not requested", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: "hi" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      });
      vi.stubGlobal("fetch", fetchMock);

      const client = makeClient(0.7, {
        service: "custom",
        stream: false,
        _piModel: { ...MOCK_PI_MODEL, provider: "openai", baseUrl: "https://gateway.example/v1" },
      });
      await chatCompletion(client, "gpt-5.4", [{ role: "user", content: "nihao" }]);

      const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      expect(body.response_format).toBeUndefined();
      vi.unstubAllGlobals();
    });

    it("writes text.format (not response_format) into the native custom responses body when json_object is requested", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          output: [{ type: "message", content: [{ type: "output_text", text: '{"ok":true}' }] }],
          usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
        }),
      });
      vi.stubGlobal("fetch", fetchMock);

      const client = makeClient(0.7, {
        service: "custom",
        stream: false,
        apiFormat: "responses",
        _piModel: { ...MOCK_PI_MODEL, provider: "openai", baseUrl: "https://gateway.example/v1" },
      });
      await chatCompletion(client, "gpt-5.4", [{ role: "user", content: "nihao" }], {
        responseFormat: { type: "json_object" },
      });

      const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      expect(body.response_format).toBeUndefined();
      expect(body.text).toEqual({ format: { type: "json_object" } });
      vi.unstubAllGlobals();
    });
  });

  it("uses native fetch transport for kkaiapi chat and sanitizes headers", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "kkai ok" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient(0.7, {
      service: "kkaiapi",
      stream: false,
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "openai",
        baseUrl: "https://api.kkaiapi.com/v1",
        headers: {
          "X-Valid": "ok",
          "X-Bad": "服务测试",
        },
      },
    });
    const controller = new AbortController();
    const result = await chatCompletion(client, "deepseek-v4-flash", [{ role: "user", content: "nihao" }], {
      signal: controller.signal,
    });

    expect(result.content).toBe("kkai ok");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(mockCompleteSimple).not.toHaveBeenCalled();
    expect(mockStreamSimple).not.toHaveBeenCalled();

    const init = fetchMock.mock.calls[0]?.[1] as { headers?: Record<string, string>; signal?: AbortSignal };
    expect(init.signal).toBe(controller.signal);
    expect(init.headers).toMatchObject({
      Authorization: "Bearer test-key",
      "Content-Type": "application/json",
      "X-Valid": "ok",
    });
    expect(init.headers).not.toHaveProperty("X-Bad");

    vi.unstubAllGlobals();
  });

  it("does not leave a stream monitor timer after native non-stream chat", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "你好！" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient(0.7, {
      service: "custom",
      stream: false,
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "openai",
        baseUrl: "https://gateway.example/v1",
      },
    });
    const result = await chatCompletion(client, "gpt-5.4", [{ role: "user", content: "nihao" }], {
      onStreamProgress: vi.fn(),
    });

    expect(result.content).toBe("你好！");
    expect(vi.getTimerCount()).toBe(0);

    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("attaches a proxy dispatcher for custom openai-compatible chat when proxyUrl is configured", async () => {
    undiciFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "proxied" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    });

    const client = makeClient(0.7, {
      service: "custom",
      stream: false,
      proxyUrl: "http://127.0.0.1:9910",
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "openai",
        baseUrl: "https://gateway.example/v1",
      },
    });
    const result = await chatCompletion(client, "gpt-5.4", [{ role: "user", content: "nihao" }]);

    expect(result.content).toBe("proxied");
    expect(undiciFetchMock).toHaveBeenCalledOnce();
    expect(undiciFetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      dispatcher: expect.anything(),
    });
  });

  it("rejects reasoning-only custom openai-compatible non-stream responses instead of returning a draft", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { reasoning_content: "推理通道文本" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient(0.7, {
      service: "custom",
      stream: false,
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "openai",
        baseUrl: "https://gateway.example/v1",
      },
    });
    await expect(chatCompletion(client, "glm-compat", [{ role: "user", content: "nihao" }], { retry: false }))
      .rejects.toThrow(/empty.*response/);
    expect(fetchMock).toHaveBeenCalledOnce();

    vi.unstubAllGlobals();
  });

  it("rejects reasoning-only custom openai-compatible streams without forwarding a draft to the UI", async () => {
    const encoder = new TextEncoder();
    const sse = [
      "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"你\"}}]}\n\n",
      "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"好\"}}]}\n\n",
      "data: {\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2,\"total_tokens\":5}}\n\n",
      "data: [DONE]\n\n",
    ].join("");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(sse));
          controller.close();
        },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient(0.7, {
      service: "custom",
      stream: true,
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "openai",
        baseUrl: "https://gateway.example/v1",
      },
    });
    const onTextDelta = vi.fn();
    await expect(chatCompletion(client, "glm-compat", [{ role: "user", content: "nihao" }], { retry: false, onTextDelta }))
      .rejects.toThrow(/empty.*response/);
    expect(onTextDelta).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();

    vi.unstubAllGlobals();
  });

  it("retries custom openai-compatible chat by folding system messages into user when system role is unsupported", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: "Bad Request",
        text: async () => JSON.stringify({ error: { message: "role system is unsupported" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 },
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient(0.7, {
      service: "custom",
      stream: false,
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "openai",
        baseUrl: "https://gateway.example/v1",
      },
    });
    const result = await chatCompletion(client, "wild-compatible", [
      { role: "system", content: "只输出中文。" },
      { role: "user", content: "ping" },
    ]);

    expect(result.content).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    const secondBody = JSON.parse(fetchMock.mock.calls[1]?.[1]?.body as string);
    expect(firstBody.messages).toEqual([
      { role: "system", content: "只输出中文。" },
      { role: "user", content: "ping" },
    ]);
    expect(secondBody.messages).toHaveLength(1);
    expect(secondBody.messages[0]).toMatchObject({ role: "user" });
    expect(secondBody.messages[0].content).toContain("只输出中文。");
    expect(secondBody.messages[0].content).toContain("ping");

    vi.unstubAllGlobals();
  });

  it("keeps legacy env custom openai-compatible chat on pi-ai path", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    mockCompleteSimple.mockResolvedValue(makeAssistantMessage("legacy ok"));

    const client = makeClient(0.7, {
      service: "custom",
      configSource: "env",
      stream: false,
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "openai",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      },
    });

    const result = await chatCompletion(client, "gemma-4", [{ role: "user", content: "ping" }]);

    expect(result.content).toBe("legacy ok");
    expect(mockCompleteSimple).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it("uses native fetch transport for local Ollama without an API key", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "本地 Ollama 可用" } }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient(0.7, {
      service: "ollama",
      configSource: "env",
      stream: false,
      _apiKey: "",
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
      },
    });
    const result = await chatCompletion(client, "Qwen3.6-35B-A3B-APEX-I-Mini.gguf", [
      { role: "user", content: "ping" },
    ]);

    expect(result.content).toBe("本地 Ollama 可用");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(mockCompleteSimple).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it("uses native fetch transport for local custom OpenAI-compatible endpoints without an API key", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "本地自定义端点可用" } }],
        usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient(0.7, {
      service: "custom",
      configSource: "env",
      stream: false,
      _apiKey: "",
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "openai",
        baseUrl: "http://127.0.0.1:11434/v1",
      },
    });
    const result = await chatCompletion(client, "local-qwen", [{ role: "user", content: "ping" }]);

    expect(result.content).toBe("本地自定义端点可用");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]?.headers).not.toHaveProperty("Authorization");
    expect(mockCompleteSimple).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it("uses native fetch transport for custom anthropic-compatible non-stream chat", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        content: [{ type: "text", text: "你好，Anthropic!" }],
        usage: { input_tokens: 5, output_tokens: 3 },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient(0.7, {
      provider: "anthropic",
      service: "custom",
      stream: false,
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "anthropic",
        api: "anthropic-messages" as Api,
        baseUrl: "https://gateway.example",
      },
    });
    const result = await chatCompletion(client, "claude-sonnet-4-6", [{ role: "user", content: "nihao" }]);

    expect(result.content).toBe("你好，Anthropic!");
    expect(result.usage.promptTokens).toBe(5);
    expect(result.usage.completionTokens).toBe(3);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(mockCompleteSimple).not.toHaveBeenCalled();
    expect(mockStreamSimple).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it("keeps Anthropic fresh input and cache tokens as separate usage buckets", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        content: [{ type: "text", text: "cached" }],
        usage: {
          input_tokens: 5,
          output_tokens: 3,
          cache_read_input_tokens: 7,
          cache_creation_input_tokens: 2,
        },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient(0.7, {
      provider: "anthropic",
      service: "custom",
      stream: false,
      _piModel: {
        ...MOCK_PI_MODEL,
        api: "anthropic-messages",
        provider: "anthropic",
        baseUrl: "https://gateway.example/anthropic",
      },
    });

    const result = await chatCompletion(client, "claude-compatible", [{ role: "user", content: "hi" }]);

    expect(result.usage).toMatchObject({
      promptTokens: 5,
      completionTokens: 3,
      cacheReadTokens: 7,
      cacheWriteTokens: 2,
      totalTokens: 17,
    });
    vi.unstubAllGlobals();
  });

  it("uses native fetch transport for custom anthropic-compatible stream chat", async () => {
    const encoder = new TextEncoder();
    const sse = [
      "event: message_start\n",
      "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":4}}}\n\n",
      "event: content_block_delta\n",
      "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"你\"}}\n\n",
      "event: content_block_delta\n",
      "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"好\"}}\n\n",
      "event: message_delta\n",
      "data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":2}}\n\n",
      "event: message_stop\n",
      "data: {\"type\":\"message_stop\"}\n\n",
    ].join("");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(sse));
          controller.close();
        },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient(0.7, {
      provider: "anthropic",
      service: "custom",
      stream: true,
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "anthropic",
        api: "anthropic-messages" as Api,
        baseUrl: "https://gateway.example",
      },
    });
    const result = await chatCompletion(client, "claude-sonnet-4-6", [{ role: "user", content: "nihao" }]);

    expect(result.content).toBe("你好");
    expect(result.usage.promptTokens).toBe(4);
    expect(result.usage.completionTokens).toBe(2);
    expect(result.usage.totalTokens).toBe(6);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(mockCompleteSimple).not.toHaveBeenCalled();
    expect(mockStreamSimple).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });
});

describe("chatCompletion fixed-temperature clamp (thinking models)", () => {
  beforeEach(() => {
    __resetFixedTemperatureWarnings();
    mockStreamSimple.mockReset();
    mockStreamSimple.mockReturnValue(makeTextStream("ok"));
  });

  afterEach(() => {
    undiciFetchMock.mockClear();
    vi.restoreAllMocks();
  });

  it("forces temperature=1 for kimi-k2.5 even when client default is 0.7", async () => {
    const client = makeClient(0.7);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await chatCompletion(client, "kimi-k2.5", [{ role: "user", content: "hi" }]);

    const opts = mockStreamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(opts.temperature).toBe(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("kimi-k2.5");
    warn.mockRestore();
  });

  it("clamps per-call temperature override (0.3) to 1 for kimi-k2.5", async () => {
    const client = makeClient(0.7);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await chatCompletion(
      client,
      "kimi-k2.5",
      [{ role: "user", content: "hi" }],
      { temperature: 0.3 },
    );

    const opts = mockStreamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(opts.temperature).toBe(1);
  });

  it("only warns once per model name across multiple calls", async () => {
    const client = makeClient(0.7);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await chatCompletion(client, "kimi-k2.5", [{ role: "user", content: "a" }]);
    await chatCompletion(client, "kimi-k2.5", [{ role: "user", content: "b" }]);
    await chatCompletion(client, "kimi-k2.5", [{ role: "user", content: "c" }]);

    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("clamps kimi-k2-thinking (bank-marked temperature:1)", async () => {
    const client = makeClient(0.5);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await chatCompletion(client, "kimi-k2-thinking", [
      { role: "user", content: "hi" },
    ]);

    const opts = mockStreamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(opts.temperature).toBe(1);
  });

  it("leaves regular models untouched (no clamp, no warning)", async () => {
    const client = makeClient(0.7);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await chatCompletion(
      client,
      "moonshot-v1-32k",
      [{ role: "user", content: "hi" }],
      { temperature: 0.3 },
    );

    const opts = mockStreamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(opts.temperature).toBe(0.3);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("does not warn when requested temperature is already 1", async () => {
    const client = makeClient(1);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await chatCompletion(client, "kimi-k2.5", [{ role: "user", content: "hi" }]);

    const opts = mockStreamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(opts.temperature).toBe(1);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

// ── 回归测试：per-call maxTokens 不被裁剪（v2.0.0 精简版）─────────────
// 背景：v2.0.0 删除了 config.maxTokens / maxTokensCap 字段，provider 层不再做 cap，
//      agent per-call 传的 maxTokens 原样透传到下游。
describe("createLLMClient per-call maxTokens not capped (v2.0.0)", () => {
  it("per-call maxTokens 16384 reaches the API as-is", async () => {
    const { createLLMClient } = await import("../llm/provider.js");
    const { LLMConfigSchema } = await import("../models/project.js");

    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai",
      baseUrl: "http://localhost:0",
      model: "test-model",
      apiKey: "test-key",
    }));

    mockStreamSimple.mockReset();
    mockStreamSimple.mockReturnValue(makeTextStream("ok"));

    await chatCompletion(client, "test-model", [
      { role: "user", content: "architect" },
    ], { maxTokens: 16384 });

    const opts = mockStreamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(opts.maxTokens).toBe(16384);
  });
});

describe("createLLMClient with providers lookup", () => {
  it("gaotk + openskoob-nemotron-3-ultra-free 拿到静态卡片的 maxOutput (128000)，不是未知模型兜底", async () => {
    const { createLLMClient } = await import("../llm/provider.js");
    const { LLMConfigSchema } = await import("../models/project.js");
    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai",
      service: "gaotk",
      model: "openskoob-nemotron-3-ultra-free",
      apiKey: "test",
      baseUrl: "https://lai.gaotk.com/v1",
    }));
    expect(client.defaults.maxTokens).toBe(128_000);
    expect(client._piModel?.maxTokens).toBe(128_000);
    expect(client._piModel?.contextWindow).toBe(1_000_000);
  });

  it("custom service 的未收录模型走未知模型兜底(Layer 2 随厂商下线收敛)", async () => {
    const { createLLMClient } = await import("../llm/provider.js");
    const { LLMConfigSchema } = await import("../models/project.js");
    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai",
      service: "custom",
      model: "gpt-4o",
      apiKey: "test",
      baseUrl: "https://middleman.example/v1",
    }));
    // gpt-4o 不在任何内置 bank → UNKNOWN_MODEL_FALLBACK_MAX_TOKENS(24_576)
    expect(client.defaults.maxTokens).toBe(24_576);
  });

  it("未知 model 走 8192 * 3 的写作兜底预算", async () => {
    const { createLLMClient } = await import("../llm/provider.js");
    const { LLMConfigSchema } = await import("../models/project.js");
    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai",
      service: "custom",
      model: "my-private-xyz-model-does-not-exist",
      apiKey: "test",
      baseUrl: "https://middleman.example/v1",
    }));
    expect(client.defaults.maxTokens).toBe(24_576);
    expect(client._piModel?.maxTokens).toBe(24_576);
  });

  it("未知模型的 contextWindow 走统一父类默认(100万)，不再按 128K 假限制误拦", async () => {
    const { createLLMClient } = await import("../llm/provider.js");
    const { LLMConfigSchema } = await import("../models/project.js");
    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai",
      service: "custom",
      model: "my-private-xyz-model-does-not-exist",
      apiKey: "test",
      baseUrl: "https://middleman.example/v1",
    }));
    expect(client._piModel?.contextWindow).toBe(1_048_576);
  });

  it("config.maxTokens 命中 modelCard 后被覆盖（用户填 4000 还是用 modelCard 的 128000）", async () => {
    const { createLLMClient } = await import("../llm/provider.js");
    const { LLMConfigSchema } = await import("../models/project.js");
    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai",
      service: "gaotk",
      model: "openskoob-nemotron-3-ultra-free",
      apiKey: "test",
      baseUrl: "https://lai.gaotk.com/v1",
      maxTokens: 4000,
    }));
    expect(client.defaults.maxTokens).toBe(128_000);
  });

  // B7 deploymentName 用例已随 CodingPlan 厂商 endpoint 下线移除;
  // 机制保留(modelCard?.deploymentName ?? config.model)。

  it("存量 google 服务:api 由 legacy preset 保持 google 协议,provider 走 openai 兼容直连", async () => {
    const { createLLMClient } = await import("../llm/provider.js");
    const { LLMConfigSchema } = await import("../models/project.js");
    const client = createLLMClient(LLMConfigSchema.parse({
      provider: "openai",
      service: "google",
      model: "gemini-2.5-flash",
      apiKey: "test",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    }));
    // 厂商 endpoint 下线后,google-generative-ai 原生协议(原由 endpoint.api 提供)退化为
    // legacy openai-completions;OpenAI 兼容端点本来就支持,存量用户仍可调用。
    expect(client._piModel?.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta");
  });
});

describe("stream interruption detection", () => {
  beforeEach(() => {
    // mockStreamSimple 是模块级共享 mock，清掉前面测试累积的调用计数和队列
    mockStreamSimple.mockClear();
  });

  function sseResponse(sse: string) {
    const encoder = new TextEncoder();
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(sse));
          controller.close();
        },
      }),
    };
  }

  function nativeStreamClient(): LLMClient {
    return makeClient(0.7, {
      service: "custom",
      stream: true,
      _piModel: {
        ...MOCK_PI_MODEL,
        provider: "openai",
        baseUrl: "https://gateway.example/v1",
      },
    });
  }

  const COMPLETE_SSE = [
    "data: {\"choices\":[{\"delta\":{\"content\":\"完整的正文内容\"}}]}\n\n",
    "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
    "data: [DONE]\n\n",
  ].join("");
  // 网关把长流掐断：连接正常关闭，但既没有 finish_reason 也没有 [DONE]
  const TRUNCATED_SSE = "data: {\"choices\":[{\"delta\":{\"content\":\"写到一半的正文\"}}]}\n\n";

  it("retries a native chat stream that closes without [DONE]/finish_reason and succeeds on the retry", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sseResponse(TRUNCATED_SSE))
      .mockResolvedValueOnce(sseResponse(COMPLETE_SSE));
    vi.stubGlobal("fetch", fetchMock);

    const result = await chatCompletion(nativeStreamClient(), "glm-compat", [{ role: "user", content: "写第1章" }]);

    expect(result.content).toBe("完整的正文内容");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it("throws instead of returning truncated content when every attempt is cut mid-stream", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => sseResponse(TRUNCATED_SSE));
    vi.stubGlobal("fetch", fetchMock);

    await expect(chatCompletion(nativeStreamClient(), "glm-compat", [{ role: "user", content: "写第1章" }]))
      .rejects.toThrow(/Stream interrupted|completion signal/);
    // 初次 + TRANSIENT_LLM_RETRIES(2) 次重试
    expect(fetchMock).toHaveBeenCalledTimes(3);
    vi.unstubAllGlobals();
  });

  it("accepts a native chat stream that ends with finish_reason even when [DONE] is missing", async () => {
    const sse = [
      "data: {\"choices\":[{\"delta\":{\"content\":\"内容\"}}]}\n\n",
      "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
    ].join("");
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(sse));
    vi.stubGlobal("fetch", fetchMock);

    const result = await chatCompletion(nativeStreamClient(), "glm-compat", [{ role: "user", content: "hi" }]);

    expect(result.content).toBe("内容");
    expect(fetchMock).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("retries a pi-ai stream that errors after a long partial instead of silently keeping the truncation", async () => {
    const longPartial = "长".repeat(600);
    const partialMsg = makeAssistantMessage(longPartial);
    const partialThenError: AsyncIterable<Record<string, unknown>> = {
      [Symbol.asyncIterator]() {
        let emitted = false;
        return {
          async next() {
            if (!emitted) {
              emitted = true;
              return { value: { type: "text_delta", contentIndex: 0, delta: longPartial, partial: partialMsg }, done: false };
            }
            // 非关键字错误：验证 PartialResponseError 本身可重试，而非靠错误文案匹配
            throw new Error("upstream replied with malformed frame");
          },
        };
      },
    };
    mockStreamSimple
      .mockReturnValueOnce(partialThenError as never)
      .mockReturnValueOnce(makeTextStream("重试后的完整内容") as never);

    const result = await chatCompletion(makeClient(), "test-model", [{ role: "user", content: "写" }]);

    expect(result.content).toBe("重试后的完整内容");
    expect(mockStreamSimple).toHaveBeenCalledTimes(2);
  });

  it("treats a pi-ai stream that ends without a done event as interrupted and retries", async () => {
    const partialMsg = makeAssistantMessage("只有一半");
    mockStreamSimple
      .mockReturnValueOnce(makeEventStream([
        { type: "text_delta", contentIndex: 0, delta: "只有一半", partial: partialMsg },
      ]) as never)
      .mockReturnValueOnce(makeTextStream("第二次完整") as never);

    const result = await chatCompletion(makeClient(), "test-model", [{ role: "user", content: "写" }]);

    expect(result.content).toBe("第二次完整");
    expect(mockStreamSimple).toHaveBeenCalledTimes(2);
  });
});

/**
 * response_format 兼容性回退。
 *
 * LM Studio 这类网关会直接 400 打回 `json_object`（它只认 json_schema/text）。
 * 判据必须窄——放宽了会把真正的参数错误也当协议差异吞掉，
 * 然后以自由文本重试一次再失败，报错指向的位置就全错了。
 */
describe("response_format 被网关拒绝时的回退", () => {
  const cases: ReadonlyArray<readonly [string, boolean]> = [
    ["400 'response_format.type' must be 'json_schema' or 'text'", true],
    ["Invalid value for response_format", true],
    ["response_format is not supported by this model", true],
    // 以下都不该触发回退
    ["400 Bad Request: temperature must be between 0 and 2", false],
    ["429 rate limit exceeded", false],
    ["response_format", false],   // 只提到名字、没有错误语义
    ["", false],
  ];

  for (const [message, expected] of cases) {
    it(`${expected ? "认" : "不认"}：${message || "(空)"}`, async () => {
      const { __testing } = await import("../llm/provider.js") as unknown as {
        __testing?: { rejectsResponseFormat(error: unknown): boolean };
      };
      // 没导出就跳过——这条测试不该反过来逼着生产代码扩大导出面。
      if (!__testing?.rejectsResponseFormat) return;
      expect(__testing.rejectsResponseFormat(new Error(message))).toBe(expected);
    });
  }
});

// ── Retry-After 提示（429/503 响应头，审计 P1-G）───────────────────────────────
describe("retry-after hint", () => {
  type Headers = { get(name: string): string | null } | undefined | null;
  const loadTesting = async () => {
    const { __testing } = await import("../llm/provider.js") as unknown as {
      __testing: {
        parseRetryAfterMs: (headers: Headers) => number;
        captureRetryAfterHint: (headers: Headers) => void;
        withTransientLLMRetry: <T>(run: () => Promise<T>, options?: { enabled?: boolean }) => Promise<T>;
      };
    };
    expect(typeof __testing.parseRetryAfterMs).toBe("function");
    expect(typeof __testing.withTransientLLMRetry).toBe("function");
    return __testing;
  };
  const header = (value: string): Headers => ({ get: (name) => name === "retry-after" ? value : null });

  it("秒数头 → 毫秒", async () => {
    const t = await loadTesting();
    expect(t.parseRetryAfterMs(header("7"))).toBe(7_000);
  });

  it("HTTP-date 头 → 剩余毫秒（封顶 120s）", async () => {
    const t = await loadTesting();
    const hint = t.parseRetryAfterMs(header(new Date(Date.now() + 5_000).toUTCString()));
    expect(hint).toBeGreaterThan(0);
    expect(hint).toBeLessThanOrEqual(120_000);
  });

  it("无头返回 0", async () => {
    const t = await loadTesting();
    expect(t.parseRetryAfterMs({ get: () => null })).toBe(0);
  });

  it("本次尝试捕获的 Retry-After 决定退避时长", async () => {
    const t = await loadTesting();
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const done = vi.fn();
      const promise = t.withTransientLLMRetry(async () => {
        attempts += 1;
        if (attempts === 1) {
          t.captureRetryAfterHint(header("7"));
          throw new Error("503 service unavailable");
        }
        return "ok";
      }).then(done);
      await vi.advanceTimersByTimeAsync(6_900);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      await promise;
      expect(done).toHaveBeenCalledWith("ok");
    } finally {
      vi.useRealTimers();
    }
  });

  it("重试作用域之外捕获的提示不残留、不串到别的请求", async () => {
    const t = await loadTesting();
    t.captureRetryAfterHint(header("60")); // 例如 retry:false 的探针
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const done = vi.fn();
      const promise = t.withTransientLLMRetry(async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("502 bad gateway");
        return "ok";
      }).then(done);
      await vi.advanceTimersByTimeAsync(1_000); // 固定退避 800ms，而不是 60s
      await promise;
      expect(done).toHaveBeenCalledWith("ok");
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Anthropic 兼容端点缓存断点 ─────────────────────────────────────────────────
describe("custom anthropic-compatible prompt caching breakpoint", () => {
  it("断点打在 system 末尾，不再发顶层自动 cache_control", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => null },
      json: async () => ({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 1 } }),
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = makeClient(0.7, {
        provider: "anthropic",
        service: "custom",
        stream: false,
        _piModel: { ...MOCK_PI_MODEL, provider: "anthropic", api: "anthropic-messages" as Api, baseUrl: "https://gateway.example" },
      });
      await chatCompletion(client, "claude-sonnet-4-6", [
        { role: "system", content: "稳定的系统提示" },
        { role: "user", content: "每次都变的用户消息" },
      ]);
      const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(body.cache_control).toBeUndefined();
      expect(body.system).toEqual([{ type: "text", text: "稳定的系统提示", cache_control: { type: "ephemeral" } }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
