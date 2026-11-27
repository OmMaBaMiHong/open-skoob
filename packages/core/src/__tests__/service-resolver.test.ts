// packages/core/src/__tests__/service-resolver.test.ts
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Models that exist in pi-ai's built-in registry (simulated)
const KNOWN_MODELS = new Set(["gpt-4o", "kimi-k2.5", "MiniMax-M2.7"]);

// Mock pi-ai's getModel — returns undefined for models not in registry (like the real implementation)
vi.mock("@earendil-works/pi-ai/compat", () => ({
  getModel: vi.fn((provider: string, modelId: string) => {
    if (!KNOWN_MODELS.has(modelId)) return undefined;
    if (modelId === "MiniMax-M2.7" && provider === "anthropic") {
      return {
        id: modelId,
        name: modelId,
        api: "anthropic-messages",
        provider: "anthropic",
        baseUrl: "https://api.minimaxi.com/anthropic",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 204800,
        maxTokens: 131072,
      };
    }
    return {
      id: modelId,
      name: modelId,
      api: "openai-completions",
      provider,
      baseUrl: "https://api.openai.com/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 16384,
    };
  }),
  getEnvApiKey: vi.fn(() => undefined),
}));

import { resolveServiceModel } from "../llm/service-resolver.js";
import { stubCredentials, clearCredentials } from "./helpers/stub-credentials.js";

describe("resolveServiceModel", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "skoob-resolver-"));
  });

  afterEach(async () => {
    clearCredentials();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("uses the environment relay despite an old configured relay URL", async () => {
    vi.stubEnv("SKOOB_DEV_DATA_SOURCES", "1");
    vi.stubEnv("SKOOB_GAOTK_LLM_BASE", "http://127.0.0.1:8382/v1");
    stubCredentials({ gaotk: "local-test-key" });
    const result = await resolveServiceModel("gaotk", "gpt-4o", root, "https://lai.gaotk.com/v1");
    expect(result.model.baseUrl).toBe("http://127.0.0.1:8382/v1");
  });

  it("resolves built-in service with key from secrets", async () => {
    stubCredentials({ moonshot: "sk-moon" });

    const result = await resolveServiceModel("moonshot", "kimi-k2.5", root);

    expect(result.model.id).toBe("kimi-k2.5");
    expect(result.apiKey).toBe("sk-moon");
    expect(result.writingTemperature).toBe(1.0);
    expect(result.temperatureRange).toEqual([0, 1]);
  });

  it("preserves Skoob client identity for gateway agent tool calls", async () => {
    stubCredentials({ gaotk: "sk-gateway" });
    const result = await resolveServiceModel("gaotk", "openrouter/free", root);
    expect(result.model.headers).toMatchObject({ "User-Agent": "Skoob/1.3.5" });
  });

  it("resolves deepseek with correct temperature", async () => {
    stubCredentials({ deepseek: "sk-deep" });

    const result = await resolveServiceModel("deepseek", "deepseek-chat", root);

    expect(result.apiKey).toBe("sk-deep");
    expect(result.writingTemperature).toBe(1.5);
    expect(result.temperatureRange).toEqual([0, 2]);
  });

  it("legacy 服务(google)经 SERVICE_PRESETS baseUrl 兼容存量配置(无 bank 卡片时用 id 构造)", async () => {
    stubCredentials({ google: "sk-google" });

    const result = await resolveServiceModel("google", "gemini-pro-latest", root);

    // provider 家族/解析链保持 legacy 行为;baseUrl 来自 legacy SERVICE_PRESETS。
    expect(result.model.provider).toBe("google");
    expect(result.model.baseUrl).toContain("generativelanguage.googleapis.com");
  });

  it("preserves DeepSeek tool-result bridge compatibility on resolved model", async () => {
    stubCredentials({ deepseek: "sk-deep" });

    const result = await resolveServiceModel("deepseek", "deepseek-v4-pro", root);

    // 治理 P2-3 合一后与传输层(createLLMClient)同一口径：厂商 bank 下线以 baseUrl 识别,
    // deepseek 官方端点必须注入 thinkingFormat=deepseek(V4 默认思考需显式关闭)。
    expect(result.model.baseUrl).toBe("https://api.deepseek.com");
    expect(result.model.compat).toMatchObject({ thinkingFormat: "deepseek", requiresAssistantAfterToolResult: true });
  });

  it("constructs model from preset when getModel returns undefined", async () => {
    stubCredentials({ deepseek: "sk-deep" });

    // "deepseek-chat" is NOT in KNOWN_MODELS, so getModel returns undefined
    const result = await resolveServiceModel("deepseek", "deepseek-chat", root);

    expect(result.model).toBeDefined();
    expect(result.model.id).toBe("deepseek-chat");
    expect(result.model.api).toBe("openai-completions");
    expect(result.model.baseUrl).toBe("https://api.deepseek.com");
    expect(result.model.provider).toBe("openai");
    expect(result.apiKey).toBe("sk-deep");
  });

  it("falls back to env var when no secrets file", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "sk-env");

    const result = await resolveServiceModel("deepseek", "deepseek-chat", root);

    expect(result.apiKey).toBe("sk-env");
  });

  it("throws when no key found", async () => {
    await expect(
      resolveServiceModel("moonshot", "kimi-k2.5", root),
    ).rejects.toThrow(/API key/i);
  });

  it("resolves Ollama local models without an API key", async () => {
    const result = await resolveServiceModel(
      "ollama",
      "Qwen3.6-35B-A3B-APEX-I-Mini.gguf",
      root,
    );

    expect(result.apiKey).toBe("");
    expect(result.model.id).toBe("Qwen3.6-35B-A3B-APEX-I-Mini.gguf");
    expect(result.model.provider).toBe("ollama");
    expect(result.model.baseUrl).toBe("http://localhost:11434/v1");
  });

  it("resolves local custom OpenAI-compatible services without an API key", async () => {
    const result = await resolveServiceModel(
      "custom:LocalProxy",
      "gpt-5.5",
      root,
      "http://127.0.0.1:4567/v1",
    );

    expect(result.apiKey).toBe("");
    expect(result.model.id).toBe("gpt-5.5");
    expect(result.model.api).toBe("openai-completions");
    expect(result.model.baseUrl).toBe("http://127.0.0.1:4567/v1");
  });

  it("resolves custom service with baseUrl", async () => {
    stubCredentials({ "custom:内网GPT": "sk-corp" });

    const result = await resolveServiceModel(
      "custom:内网GPT",
      "gpt-4o",
      root,
      "https://llm.internal.corp/v1",
    );

    expect(result.apiKey).toBe("sk-corp");
    expect(result.model.id).toBe("gpt-4o");
  });

  it("resolves custom service with responses api format", async () => {
    stubCredentials({ "custom:内网GPT": "sk-corp" });

    const result = await resolveServiceModel(
      "custom:内网GPT",
      "gpt-5.4",
      root,
      "https://llm.internal.corp/v1",
      "responses",
    );

    expect(result.apiKey).toBe("sk-corp");
    expect(result.model.id).toBe("gpt-5.4");
    expect(result.model.api).toBe("openai-responses");
  });

  it("resolves MiniMax using the OpenAI-compatible preset endpoint", async () => {
    stubCredentials({ minimax: "sk-minimax" });

    const result = await resolveServiceModel("minimax", "MiniMax-M2.7", root);

    expect(result.apiKey).toBe("sk-minimax");
    expect(result.model.baseUrl).toBe("https://api.minimaxi.com/v1");
    expect(result.model.api).toBe("openai-completions");
    expect(result.model.provider).toBe("openai");
    expect(result.model.reasoning).toBe(false);
    // 厂商 bank 卡片下线后 contextWindow/maxTokens 走保守默认,不再保证厂商值。
    expect(result.model.contextWindow).toBeGreaterThan(0);
  });
});
