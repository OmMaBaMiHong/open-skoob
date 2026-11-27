import { describe, expect, it } from "vitest";
import { getAllEndpoints } from "../llm/providers/index.js";

describe("SkoobEndpoint.group", () => {
  it("每个非 custom endpoint 都必须声明 group 字段", () => {
    const missing = getAllEndpoints().filter((ep) => ep.id !== "custom" && !ep.group);
    expect(missing, `missing group: ${missing.map((e) => e.id).join(", ")}`).toHaveLength(0);
  });

  // 产品决策(2026-08-27):内置 provider 只保留 OpenSkoob 中转站与自定义端点;
  // 历史厂商定义已下线,存量用户配置走 skoob.json 自定义服务兼容路径。
  it("只暴露 gaotk(OpenSkoob 中转站)与 custom 两个入口", () => {
    const all = getAllEndpoints().map((ep) => ep.id).sort();
    expect(all).toEqual(["custom", "gaotk"]);
    expect(getAllEndpoints().find((ep) => ep.id === "gaotk")?.group).toBe("aggregator");
    expect(getAllEndpoints().find((ep) => ep.id === "gaotk")?.baseUrl).toContain("lai.gaotk.com");
  });

  it("gaotk 静态兜底清单为 openskoob 限时免费模型", () => {
    const models = getAllEndpoints().find((ep) => ep.id === "gaotk")?.models ?? [];
    expect(models.length).toBeGreaterThan(0);
    for (const model of models) expect(model.id.startsWith("openskoob-")).toBe(true);
  });

  it("custom endpoint 不参与分组计数", () => {
    const custom = getAllEndpoints().find((ep) => ep.id === "custom");
    expect(custom).toBeDefined();
  });
});
