import { describe, it, expect } from "vitest";
import { lookupModel, listEnabledModels } from "../llm/providers/lookup.js";

// 产品决策(2026-08-27):内置 provider 只剩 gaotk + custom。
// Layer 2 全局扫随厂商下线自然收敛;存量用户模型(deepseek-chat 等)的
// 元数据解析走 custom/live probe 路径,不再有 bank 卡片属预期行为。

describe("lookupModel", () => {
  it("gaotk 下 openskoob 免费模型精确命中(Layer 1)", () => {
    const hit = lookupModel("gaotk", "openskoob-nemotron-3-ultra-free");
    expect(hit).toBeDefined();
    expect(hit?.contextWindowTokens).toBe(1_000_000);
    expect(hit?.maxOutput).toBe(128_000);
  });

  it("大小写不敏感", () => {
    const hit = lookupModel("gaotk", "OPENSKOOB-HY3-FREE");
    expect(hit).toBeDefined();
  });

  it("未知 id 返回 undefined", () => {
    const hit = lookupModel("gaotk", "my-private-llm-does-not-exist");
    expect(hit).toBeUndefined();
  });

  /**
   * 服务列表下线了，但**明确配置的存量服务**仍要能查到自己的模型参数。
   *
   * 2026-08-29 修正：原来「下线即彻底查不到」，于是存量 deepseek 配置的
   * 上下文窗口退回 128K 兜底，而 `deepseek-v4-flash` 真实窗口是 100 万——
   * 拆长篇时接连报「超出上下文窗口」，那个限制根本不存在。
   *
   * `custom` 不在此列：自填 baseUrl 的端点能力未知（中转站可能限流或截断），
   * 保守兜底才是对的。
   */
  it("明确配置的存量服务查得到自己的模型卡", () => {
    expect(lookupModel("ppio", "deepseek/deepseek-v3.2")).toBeDefined();
    expect(lookupModel("deepseek", "deepseek-v4-flash")?.contextWindowTokens).toBe(1_000_000);
  });

  it("custom 端点仍走保守兜底 —— 中转站的实际能力未知", () => {
    expect(lookupModel("custom", "claude-sonnet-4-6")).toBeUndefined();
  });
});

describe("listEnabledModels", () => {
  it("gaotk 返回 openskoob 静态兜底清单", () => {
    const models = listEnabledModels("gaotk");
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m) => m.enabled !== false)).toBe(true);
    expect(models.every((m) => m.id.startsWith("openskoob-"))).toBe(true);
  });

  it("未知 service 返回空数组", () => {
    expect(listEnabledModels("nope")).toEqual([]);
  });
});
