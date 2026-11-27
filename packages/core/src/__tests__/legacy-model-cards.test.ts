/**
 * 存量服务的模型卡查询。
 *
 * 回归（2026-08-29）：内置服务收敛到 GAOTK + CUSTOM 之后，存量用户配置的
 * deepseek 查不到模型卡，`createLLMClient` 的上下文窗口就退回 128K 兜底。
 *
 * 代价是实打实的：`deepseek-v4-flash` 真实窗口 100 万 token，却被按 12.8 万拦下。
 * 拆一本 1440 章的书时，叙事归并与资产抽取接连报「超出上下文窗口」
 * （167K、154K、410K），整条链路卡死数小时 —— 而那个限制根本不存在。
 *
 * 同时要守住那次下线的产品决策：**服务列表不能因此变回去**。
 */
import { describe, it, expect } from "vitest";
import { lookupModel } from "../llm/providers/lookup.js";
import { getAllEndpoints, getEndpoint } from "../llm/providers/index.js";

describe("存量服务仍能查到模型能力", () => {
  it("deepseek-v4-flash 是 100 万窗口，不是 128K 兜底", () => {
    const card = lookupModel("deepseek", "deepseek-v4-flash");
    expect(card?.contextWindowTokens).toBe(1_000_000);
  });

  it("deepseek-v4-pro 同样", () => {
    expect(lookupModel("deepseek", "deepseek-v4-pro")?.contextWindowTokens).toBe(1_000_000);
  });

  it("最大输出也查得到 —— 它决定 max_tokens 上限", () => {
    expect(lookupModel("deepseek", "deepseek-v4-flash")?.maxOutput).toBeGreaterThan(100_000);
  });

  it("其他存量服务一并覆盖（moonshot）", () => {
    expect(lookupModel("moonshot", "kimi-k2.5")?.contextWindowTokens).toBeGreaterThan(128_000);
  });

  it("大小写不敏感", () => {
    expect(lookupModel("deepseek", "DeepSeek-V4-Flash")?.contextWindowTokens).toBe(1_000_000);
  });

  it("只认明确配置的服务 —— 不把官方参数套到未知端点上", () => {
    // 配 `custom` 意味着自填 baseUrl，中转站可能限流或截断，
    // 按官方参数放行反而会让请求在服务端被拒。
    expect(lookupModel("custom", "deepseek-v4-flash")).toBeUndefined();
    expect(lookupModel("不存在的服务", "deepseek-v4-flash")).toBeUndefined();
  });

  it("真不认识的模型仍返回 undefined —— 由调用方走保守默认", () => {
    expect(lookupModel("deepseek", "根本没有这个模型")).toBeUndefined();
  });
});

describe("产品决策不受影响", () => {
  it("服务列表仍然只有 GAOTK 与 CUSTOM", () => {
    expect(getAllEndpoints().map((e) => e.id).sort()).toEqual(["custom", "gaotk"]);
  });

  it("存量服务不会重新出现在服务注册表里", () => {
    expect(getEndpoint("deepseek")).toBeUndefined();
    expect(getEndpoint("moonshot")).toBeUndefined();
  });
});
