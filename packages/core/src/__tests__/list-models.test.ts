import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { listModelsForService, resolveServiceModelsBaseUrl } from "../llm/service-presets.js";

// 产品决策(2026-08-27):内置 provider 只剩 gaotk + custom。
// listModelsForService 对 gaotk 走 live /models probe(用户分组决定可见模型),
// 静态兜底清单为 openskoob 限时免费模型;存量服务(anthropic/deepseek 等)
// 经 legacy SERVICE_PRESETS 表继续兼容,但不再有内置 bank 卡片。

describe("listModelsForService", () => {
  const originalEnv = process.env.SKOOB_LLM_MODEL;
  const originalFetch = global.fetch;

  beforeEach(() => {
    delete process.env.SKOOB_LLM_MODEL;
  });

  afterEach(() => {
    if (originalEnv) process.env.SKOOB_LLM_MODEL = originalEnv;
    else delete process.env.SKOOB_LLM_MODEL;
    global.fetch = originalFetch;
  });

  it("gaotk 有 apiKey 时走 live /models probe(模型随用户分组)", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "openskoob-hy3-free" }, { id: "deepseek-v4-flash" }] }),
    } as any) as typeof fetch;
    const models = await listModelsForService("gaotk", "sk-gaotk-key");
    // live 返回的都保留
    expect(models.some((m) => m.id === "openskoob-hy3-free")).toBe(true);
    expect(models.some((m) => m.id === "deepseek-v4-flash")).toBe(true);
    // openskoob-hy3-free 命中静态兜底卡片的元数据
    const free = models.find((m) => m.id === "openskoob-hy3-free");
    expect(free?.contextWindow).toBe(190_000);
    expect(models.map((m) => m.id)).toEqual(["openskoob-hy3-free", "deepseek-v4-flash"]);
  });

  it("已授权中转站目录不可用时不混入其他分组的静态模型", async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED")) as typeof fetch;
    expect(await listModelsForService("gaotk", "sk-user-key")).toEqual([]);
  });

  it("gaotk 无 apiKey(或 live 挂了)降级到 openskoob 静态兜底清单", async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED")) as typeof fetch;
    const models = await listModelsForService("gaotk");
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m) => m.id.startsWith("openskoob-"))).toBe(true);
    expect(models.some((m) => m.id === "openskoob-nemotron-3-ultra-free")).toBe(true);
  });

  it("custom service 走 live probe;历史厂商 bank 已下线故无元数据补充", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "gpt-4o" }, { id: "my-proxy-model" }] }),
    } as any) as typeof fetch;
    const models = await listModelsForService("custom", "sk-test", "https://myproxy.example/v1");
    expect(models.some((m) => m.id === "gpt-4o")).toBe(true);
    expect(models.some((m) => m.id === "my-proxy-model")).toBe(true);
  });

  it("未知 service 返回空数组", async () => {
    const models = await listModelsForService("nonexistent-xyz");
    expect(models).toEqual([]);
  });

  it("legacy 服务(bailian)仍可通过 legacy 表解析 modelsBaseUrl 兼容存量配置", () => {
    expect(resolveServiceModelsBaseUrl("bailian")).toBe("https://dashscope.aliyuncs.com/apps/anthropic");
    expect(resolveServiceModelsBaseUrl("gaotk")).toBe("https://lai.gaotk.com/v1");
  });
});
