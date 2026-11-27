import type { Api, AssistantMessage } from "@earendil-works/pi-ai/compat";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockStreamSimple = vi.fn();

vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => {
  const original = await importOriginal<typeof import("@earendil-works/pi-ai/compat")>();
  return {
    ...original,
    streamSimple: (...args: unknown[]) => mockStreamSimple(...args),
  };
});

import { chatCompletion, createLLMClient } from "../llm/provider.js";
import { setModelThinkingEnabled, withRequestThinkingOverride } from "../llm/thinking-policy.js";

function responseStream(text: string): AsyncIterable<Record<string, unknown>> {
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions" as Api,
    provider: "deepseek",
    model: "deepseek-v4-flash",
    usage: {
      input: 3,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 4,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "text_delta", contentIndex: 0, delta: text, partial: message };
      yield { type: "done", reason: "stop", message };
    },
  };
}

function deepseekClient(thinkingBudget: number) {
  return createLLMClient({
    provider: "openai",
    service: "deepseek",
    configSource: "studio",
    baseUrl: "https://api.deepseek.com",
    apiKey: "sk-test",
    model: "deepseek-v4-flash",
    temperature: 1,
    thinkingBudget,
    apiFormat: "chat",
    stream: true,
  });
}

describe("DeepSeek V4 thinking control", () => {
  beforeEach(() => {
    mockStreamSimple.mockReset();
    mockStreamSimple.mockReturnValue(responseStream("ok"));
  });

  it("keeps the V4 model reasoning-capable so pi-ai can explicitly disable provider-default thinking", async () => {
    const client = deepseekClient(0);

    await chatCompletion(client, "deepseek-v4-flash", [{ role: "user", content: "ping" }], { retry: false });

    expect(client._piModel?.reasoning).toBe(true);
    const options = mockStreamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(options).not.toHaveProperty("reasoning");
    expect(options).not.toHaveProperty("thinkingBudgets");
  });

  it("exposes deepseek thinkingFormat so pi-ai sends thinking:disabled when the budget is zero", () => {
    const client = deepseekClient(0);
    // pi-ai 的 openai-completions 只有 compat.thinkingFormat === "deepseek" 才会在
    // 无 reasoningEffort 时发 thinking:{type:"disabled"};缺失会让 deepseek-v4-flash
    // 默认思考,思维链占满 maxTokens,导致 content 截断/为空(NER 空图谱、仿真空响应)。
    expect(client._piModel?.compat).toMatchObject({ thinkingFormat: "deepseek" });
  });

  it("keeps an explicit request on when pi-ai would disable thinking for a zero budget", async () => {
    const client = deepseekClient(0);
    await withRequestThinkingOverride(true, () => chatCompletion(client, "deepseek-v4-flash", [{ role: "user", content: "ping" }], { retry: false }));
    const options = mockStreamSimple.mock.calls[0]?.[2] as { onPayload?: (p: unknown, m: unknown) => Record<string, unknown> };
    const body = options.onPayload?.({ thinking: { type: "disabled" } }, client._piModel);
    expect(body?.thinking).toEqual({ type: "enabled" });
  });

  it("enables thinking without turning the legacy budget into a numeric limit or medium effort", async () => {
    const client = deepseekClient(4096);
    setModelThinkingEnabled(true);
    try {
      await chatCompletion(client, "deepseek-v4-flash", [{ role: "user", content: "ping" }], { retry: false });
    } finally { setModelThinkingEnabled(false); }

    expect(client._piModel?.reasoning).toBe(true);
    const options = mockStreamSimple.mock.calls[0]?.[2] as { onPayload: (p: unknown, m: unknown) => Record<string, unknown> };
    expect(options).not.toHaveProperty("reasoning");
    expect(options).not.toHaveProperty("thinkingBudgets");
    expect(options.onPayload({ thinking: { type: "disabled" } }, client._piModel).thinking).toEqual({ type: "enabled" });
  });

  it("ignores the thinking budget while the platform switch is off (default)", async () => {
    await chatCompletion(deepseekClient(4096), "deepseek-v4-flash", [{ role: "user", content: "ping" }], { retry: false });
    const options = mockStreamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(options).not.toHaveProperty("reasoning");
  });

  it("does not mark an ordinary non-reasoning model as reasoning-capable when the budget is zero", () => {
    const client = createLLMClient({
      provider: "openai",
      service: "custom",
      configSource: "studio",
      baseUrl: "https://gateway.example/v1",
      apiKey: "sk-test",
      model: "plain-chat-model",
      temperature: 0.7,
      thinkingBudget: 0,
      apiFormat: "chat",
      stream: true,
    });

    expect(client._piModel?.reasoning).toBe(false);
  });
});
