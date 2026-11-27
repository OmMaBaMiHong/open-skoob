import { afterEach, expect, it, vi } from "vitest";
import { withRequestThinkingOverride, type SkoobNativeTaskStart } from "@skoob/core";
import { normalizeContext } from "@earendil-works/pi-ai";
import { createExecutorStream, selectedRuntimeModel } from "./executor-stream.js";
import { resolveNativeRequestOptions } from "./request-options.js";

afterEach(() => vi.unstubAllGlobals());

it.each([
  { label: "max_tokens", outputLimitKnown: false, thinking: false },
  { label: "thinking.budget_tokens", outputLimitKnown: true, thinking: true },
])("reports missing original Anthropic configuration ($label) without dispatch", async ({ label, outputLimitKnown, thinking }) => {
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  const selected = { id: "claude-sonnet-4-5", api: "anthropic-messages" as const, baseUrl: "https://api.anthropic.com/v1",
    reasoning: true, contextWindow: 100000, maxTokens: 24576, outputLimitKnown };
  const request: SkoobNativeTaskStart = { type: "start", protocolVersion: 1, taskId: "missing-protocol-config", attempt: 1, inputDigest: "fixture", directory: "/tmp", task: "执行", systemPrompt: "执行", tools: [],
    model: { ...selected, requestOptions: withRequestThinkingOverride(thinking, () => resolveNativeRequestOptions({ service: "anthropic", model: selected })) } };
  const accounting = { beforeCall: vi.fn(async () => {}), markDispatched: vi.fn(), finishCall: vi.fn(async () => {}), cancelUnsent: vi.fn(async () => {}) };
  const stream = createExecutorStream({ request, apiKey: "fixture", accounting: accounting as never, signal: new AbortController().signal,
    assertActive: async () => {}, nextRequestId: () => "request", onRequest: async () => {}, onAccountingError: vi.fn(), onResult: async () => {} });
  const answer = await (await stream(selectedRuntimeModel(request, "anthropic"), normalizeContext({ messages: [{ role: "user", content: "执行", timestamp: 1 }] }))).result();
  expect(answer.errorMessage).toContain("MODEL_CONFIGURATION_MISSING");
  expect(answer.errorMessage).toContain(label);
  expect(fetch).not.toHaveBeenCalled();
  expect(accounting.beforeCall).not.toHaveBeenCalled();
});

it.each([
  { label: "absent", expected: undefined },
  { label: "request", request: 50000, expected: 50000 },
  { label: "policy", request: 2100, policy: 1800, expected: 1800 },
  { label: "stream", request: 2100, policy: 1800, stream: 2300, expected: 2300 },
  { label: "callback", callback: 9876, expected: 9876 },
  { label: "legacy thinking metadata", thinkingBudget: 1200, expected: undefined },
])("preserves explicit output options and omits SDK defaults ($label)", async limits => {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const frame = (delta: unknown, finish_reason: string | null = null) => `data: ${JSON.stringify({ id: "response", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason }],
      ...(finish_reason ? { usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } } : {}) })}\n\n`;
    return new Response(frame({ role: "assistant", content: "complete" }) + frame({}, "stop") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  }));
  const request: SkoobNativeTaskStart = { type: "start", protocolVersion: 1, taskId: "output-options", attempt: 1, inputDigest: "fixture", directory: "/tmp", task: "完整输出", systemPrompt: "遵循作者要求", tools: [],
    model: { id: "fixture", api: "openai-completions", baseUrl: "https://fixture.invalid/v1", reasoning: limits.thinkingBudget !== undefined, contextWindow: 100000, maxTokens: 2048,
      requestOptions: { thinkingLevel: limits.thinkingBudget === undefined ? "off" : "medium", payloadPatch: { thinking: { type: "disabled" } },
        ...(limits.thinkingBudget === undefined ? {} : { thinkingBudget: limits.thinkingBudget }), ...(limits.policy === undefined ? {} : { maxTokens: limits.policy }) } },
    ...(limits.request === undefined ? {} : { maxTokens: limits.request }) };
  const accounting = { beforeCall: vi.fn(async () => {}), markDispatched: vi.fn(), finishCall: vi.fn(async () => {}), cancelUnsent: vi.fn(async () => {}) };
  const onPayload = vi.fn((payload: unknown) => ({ ...payload as Record<string, unknown>, callback_marker: "retained", ...(limits.callback === undefined ? {} : { max_tokens: limits.callback }) }));
  const onResult = vi.fn(async () => {});
  const stream = createExecutorStream({ request, apiKey: "fixture", accounting: accounting as never, signal: new AbortController().signal,
    assertActive: async () => {}, nextRequestId: () => "request", onRequest: async () => {}, onAccountingError: vi.fn(), onResult });
  const output = await stream(selectedRuntimeModel(request, "fixture"), normalizeContext({ messages: [{ role: "user", content: "执行任务", timestamp: 1 }] }), {
    onPayload, ...(limits.stream === undefined ? {} : { maxTokens: limits.stream }),
  });
  const answer = await output.result();
  expect(answer.stopReason, answer.errorMessage).toBe("stop");
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ callback_marker: "retained", thinking: { type: "disabled" } });
  expect(bodies[0]).not.toHaveProperty("reasoning_effort");
  expect(onPayload).toHaveBeenCalledOnce();
  if (limits.expected === undefined) {
    expect(bodies[0]).not.toHaveProperty("max_tokens");
    expect(bodies[0]).not.toHaveProperty("max_completion_tokens");
  } else expect(bodies[0].max_tokens ?? bodies[0].max_completion_tokens).toBe(limits.expected);
  if (limits.callback !== undefined) expect(bodies[0]).not.toHaveProperty("max_completion_tokens");
  expect(accounting.beforeCall).toHaveBeenCalledOnce();
  expect(accounting.finishCall).toHaveBeenCalledOnce();
  expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ requestedThinking: limits.thinkingBudget !== undefined, appliedThinkingMode: "disabled" }));
});

it.each([
  { id: "claude-fixture", thinking: true, extra: { thinking: { type: "enabled", budget_tokens: 1234 }, output_config: { effort: "low" } }, expected: { thinking: { type: "enabled", budget_tokens: 1234 }, output_config: { effort: "low" } } },
  { id: "claude-sonnet-4-6", thinking: true, extra: { thinking: { type: "enabled", budget_tokens: 1234 } }, expected: { thinking: { type: "enabled", budget_tokens: 1234 } } },
  { id: "claude-sonnet-4-6", thinking: true, extra: {}, expected: { thinking: { type: "adaptive" } } },
  { id: "claude-sonnet-4-6", thinking: false, extra: {}, expected: { thinking: { type: "disabled" } } },
])("preserves Anthropic thinking=$thinking for $id without a platform budget", async ({ id, thinking, extra, expected }) => {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const event = (type: string, value: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
    return new Response(event("message_start", { message: { id: "fixture", type: "message", role: "assistant", model: "claude-fixture", content: [], stop_reason: null, usage: { input_tokens: 2, output_tokens: 1 } } })
      + event("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
      + event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "complete" } })
      + event("content_block_stop", { index: 0 })
      + event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } })
      + event("message_stop", {}), { headers: { "content-type": "text/event-stream" } });
  }));
  const selected = { id, api: "anthropic-messages" as const, baseUrl: "https://fixture.invalid", reasoning: true, contextWindow: 100000, maxTokens: 16384 };
  const policy = withRequestThinkingOverride(thinking, () => resolveNativeRequestOptions({ service: "anthropic", model: selected, maxTokens: 8192,
    defaults: { temperature: 1, maxTokens: 8192, thinkingBudget: 2048, extra } }));
  const request: SkoobNativeTaskStart = { type: "start", protocolVersion: 1, taskId: "explicit-thinking", attempt: 1, inputDigest: "fixture", directory: "/tmp", task: "完整输出", systemPrompt: "遵循作者要求", tools: [],
    model: { ...selected, requestOptions: policy } };
  const accounting = { beforeCall: vi.fn(async () => {}), markDispatched: vi.fn(), finishCall: vi.fn(async () => {}), cancelUnsent: vi.fn(async () => {}) };
  const stream = createExecutorStream({ request, apiKey: "fixture", accounting: accounting as never, signal: new AbortController().signal,
    assertActive: async () => {}, nextRequestId: () => "request", onRequest: async () => {}, onAccountingError: vi.fn(), onResult: async () => {} });
  const answer = await (await stream(selectedRuntimeModel(request, "fixture"), normalizeContext({ messages: [{ role: "user", content: "执行任务", timestamp: 1 }] }))).result();
  expect(answer.stopReason, answer.errorMessage).toBe("stop");
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ ...expected, max_tokens: 8192 });
  if (!("budget_tokens" in expected.thinking)) expect(bodies[0].thinking).not.toHaveProperty("budget_tokens");
});

it.each([
  { thinking: false, effort: undefined, expected: "none" },
  { thinking: true, effort: undefined, expected: undefined },
  { thinking: true, effort: "low", expected: "low" },
  { thinking: true, effort: "none", expected: "none" },
  { thinking: true, effort: undefined, nativeEffort: "none", expected: "none" },
  { thinking: false, effort: undefined, generic: true, expected: "none" },
  { thinking: true, effort: undefined, generic: true, expected: undefined },
  { thinking: true, effort: undefined, gpt54: true, expected: "medium" },
  { thinking: false, effort: undefined, gpt54: true, expected: "none" },
])("maps native Responses thinking=$thinking and preserves explicit effort=$effort native=$nativeEffort generic=$generic", async ({ thinking, effort, nativeEffort, generic, gpt54, expected }) => {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const item = { id: "fc_1", type: "function_call", call_id: "call_1", name: "done", arguments: "{}", status: "completed" };
    const events = [{ type: "response.created", response: { id: "fixture", status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "fixture", status: "completed", output: [item], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } }];
    return new Response(events.map(value => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  }));
  const request: SkoobNativeTaskStart = { type: "start", protocolVersion: 1, taskId: "response-thinking", attempt: 1, inputDigest: "fixture", directory: "/tmp", task: "执行任务", systemPrompt: "遵循作者要求", tools: [],
    model: { id: "deepseek-flash", api: "openai-responses", baseUrl: "https://fixture.invalid/v1", reasoning: true, contextWindow: 100000, maxTokens: 16384,
      requestOptions: { thinkingLevel: thinking ? "inherit" : "off", payloadPatch: { thinking: { type: thinking ? "enabled" : "disabled" },
        ...(effort ? { reasoning_effort: effort } : {}), ...(nativeEffort ? { reasoning: { effort: nativeEffort } } : {}) } } } };
  if (generic || gpt54) {
    request.model.id = gpt54 ? "gpt-5.4" : "custom-reasoner";
    request.model.requestOptions = withRequestThinkingOverride(thinking, () => resolveNativeRequestOptions({ service: "custom", model: request.model,
      defaults: { temperature: 0.7, maxTokens: 24576, thinkingBudget: 2048, extra: {} } }));
  }
  const accounting = { beforeCall: vi.fn(async () => {}), markDispatched: vi.fn(), finishCall: vi.fn(async () => {}), cancelUnsent: vi.fn(async () => {}) };
  const stream = createExecutorStream({ request, apiKey: "fixture", accounting: accounting as never, signal: new AbortController().signal,
    assertActive: async () => {}, nextRequestId: () => "request", onRequest: async () => {}, onAccountingError: vi.fn(), onResult: async () => {} });
  const answer = await (await stream(selectedRuntimeModel(request, "fixture"), normalizeContext({ messages: [{ role: "user", content: "执行任务", timestamp: 1 }] }))).result();
  expect(answer.stopReason, answer.errorMessage).toBe("toolUse");
  expect(bodies).toHaveLength(1);
  expect((bodies[0].reasoning as { effort?: string } | undefined)?.effort).toBe(expected);
  expect(bodies[0]).not.toHaveProperty("thinking");
  expect(bodies[0]).not.toHaveProperty("reasoning_effort");
  expect(bodies[0]).not.toHaveProperty("max_output_tokens");
});
