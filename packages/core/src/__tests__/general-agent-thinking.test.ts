import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { runAgentSession } from "../agent/agent-session.js";
import { setModelThinkingEnabled, setThinkingNodeOverrides } from "../llm/thinking-policy.js";
import { setCustomCapabilityRules } from "../llm/model-capabilities.js";

const streamSimple = vi.hoisted(() => vi.fn());
vi.mock("@earendil-works/pi-ai/compat", async original => ({
  ...await original<typeof import("@earendil-works/pi-ai/compat")>(), streamSimple,
}));
vi.mock("../llm/call-log.js", async original => ({
  ...await original<typeof import("../llm/call-log.js")>(), recordLlmCall: vi.fn(),
}));
vi.mock("../agent/llm-stub.js", () => ({ isLlmStubEnabled: () => false }));

const model: Model<Api> = { id: "deepseek-fixture", name: "Fixture", api: "openai-completions", provider: "fixture",
  baseUrl: "https://unused.invalid", reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
beforeEach(() => {
  streamSimple.mockReset().mockImplementation((selected: Model<Api>) => {
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "公开答复" }],
      model: selected.id, api: selected.api, provider: selected.provider, timestamp: Date.now(), stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(); });
    return stream;
  });
  setModelThinkingEnabled(false); setThinkingNodeOverrides({}); setCustomCapabilityRules([]);
});
afterEach(() => { setModelThinkingEnabled(false); setThinkingNodeOverrides({}); setCustomCapabilityRules([]); });

async function sent(overrides: Partial<Model<Api>> = {}) {
  const selected = { ...model, ...overrides };
  const result = await runAgentSession({ model: selected, apiKey: "fixture-key", sessionKind: "general", sessionId: "fixture",
    bookId: null, projectRoot: "/unused", language: "zh", pipeline: {} as never,
    general: { actorId: "owner", history: [], input: { role: "user", timestamp: Date.now(), content: "你好" },
      prepareTurn: async () => ({ systemPrompt: "回答用户", capabilities: [] }), authorizedEffects: async () => [] },
  }, "");
  expect(result.responseText).toBe("公开答复");
  expect(streamSimple).toHaveBeenCalledOnce();
  expect(streamSimple.mock.calls[0]![0]).toBe(selected);
  const options = streamSimple.mock.calls[0]![2] as SimpleStreamOptions;
  const payload = { model: selected.id, messages: [], temperature: 0.6 };
  return { options, payload: await options.onPayload?.(payload, selected) ?? payload };
}

it.each([false, true])("keeps MiniMax M2 reasoning separated with platform thinking=%s", async enabled => {
  setModelThinkingEnabled(enabled);
  expect((await sent({ provider: "minimax", id: "MiniMax-M2.5" })).payload)
    .toEqual({ model: "MiniMax-M2.5", messages: [], temperature: 0.6, reasoning_split: true });
});

it("honors the current MiniMax M3 always-off policy even when the platform permits thinking", async () => {
  setModelThinkingEnabled(true);
  expect((await sent({ provider: "minimax", id: "MiniMax-M3" })).payload)
    .toMatchObject({ reasoning_split: true, thinking: { type: "disabled" } });
});

it("composes custom always parameters with the thinking-off override", async () => {
  setCustomCapabilityRules([{ id: "fixture", label: "Fixture", match: { service: "fixture" },
    capabilities: { alwaysPatch: { reasoning_split: true, thinking: { type: "enabled" } }, disableThinkingPatch: { thinking: { type: "disabled" } } } }]);
  expect((await sent()).payload).toMatchObject({ reasoning_split: true, thinking: { type: "disabled" } });
});

it("keeps always parameters when the agent.general node permits thinking", async () => {
  setThinkingNodeOverrides({ "agent.general": true });
  setCustomCapabilityRules([{ id: "fixture", label: "Fixture", match: { service: "fixture" },
    capabilities: { alwaysPatch: { reasoning_split: true }, disableThinkingPatch: { thinking: { type: "disabled" } } } }]);
  expect((await sent()).payload).toEqual({ model: model.id, messages: [], temperature: 0.6, reasoning_split: true });
});

it("keeps the existing DeepSeek off parameter and respects a node override", async () => {
  expect((await sent()).payload).toMatchObject({ thinking: { type: "disabled" } });
  streamSimple.mockClear(); setThinkingNodeOverrides({ "agent.general": true });
  expect((await sent()).options.onPayload).toBeUndefined();
});

it("does not invent request fields or switch models for an unknown capability", async () => {
  expect((await sent({ id: "unknown-model" })).options.onPayload).toBeUndefined();
});

it.each(["glm-5.3", "glm-5.3-flash", "z-ai/glm-5.3"])("sends valid required thinking parameters for %s through a relay", async id => {
  const off = await sent({ provider: "gaotk", id });
  expect(off.payload).toMatchObject({ thinking: { type: "enabled" }, reasoning_effort: "low" });
  streamSimple.mockClear(); setModelThinkingEnabled(true);
  expect((await sent({ provider: "gaotk", id })).payload)
    .toMatchObject({ thinking: { type: "enabled" }, reasoning_effort: "max" });
});

it("does not inject OpenAI-compatible fields into a different wire protocol", async () => {
  expect((await sent({ provider: "minimax", id: "MiniMax-M3", api: "anthropic-messages" })).options.onPayload).toBeUndefined();
});
