import { describe, it, expect } from "vitest";
import { getAllEndpoints, getEndpoint } from "../llm/providers/index.js";

// 产品决策(2026-08-27):内置 provider 收敛为 OpenSkoob 中转站 + 自定义端点两个入口。
// 历史厂商 endpoint 定义已下线;存量用户配置走 skoob.json 自定义服务兼容路径,
// 温度/参数由 service-presets.ts 的 legacy 表继续提供。

describe("providers structural integrity", () => {
  it("每个 provider 必填字段都存在", () => {
    const gatewayProviders = new Set(["custom"]);
    for (const p of getAllEndpoints()) {
      expect(p.id).toBeTruthy();
      expect(p.label).toBeTruthy();
      expect(p.api).toMatch(/^(openai-completions|openai-responses|anthropic-messages|google-generative-ai)$/);
      // gateway/anchor provider 允许 baseUrl 为空（由用户填）
      if (gatewayProviders.has(p.id)) {
        expect(typeof p.baseUrl).toBe("string");
      } else {
        expect(p.baseUrl, `provider=${p.id}`).toBeTruthy();
      }
    }
  });

  it("每个 model card 必填字段都存在且 contextWindowTokens >= maxOutput", () => {
    for (const p of getAllEndpoints()) {
      for (const m of p.models) {
        expect(m.id, `provider=${p.id}`).toBeTruthy();
        expect(m.maxOutput, `provider=${p.id} model=${m.id}`).toBeGreaterThan(0);
        expect(m.contextWindowTokens, `provider=${p.id} model=${m.id}`).toBeGreaterThanOrEqual(m.maxOutput);
      }
    }
  });

  it("每个 provider 的 id 唯一", () => {
    const ids = getAllEndpoints().map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("每个 provider 里 models 的 id 唯一", () => {
    for (const p of getAllEndpoints()) {
      const ids = p.models.map((m) => m.id);
      expect(new Set(ids).size, `provider=${p.id} 有重复 model id`).toBe(ids.length);
    }
  });

  it("只内置 gaotk 与 custom 两个入口", () => {
    expect(getAllEndpoints().map((p) => p.id).sort()).toEqual(["custom", "gaotk"]);
  });

  it("gaotk: OpenSkoob 中转站锚点(checkModel=免费档模型, openskoob 静态兜底清单)", () => {
    const gaotk = getEndpoint("gaotk");
    expect(gaotk?.baseUrl).toBe("https://lai.gaotk.com/v1");
    expect(gaotk?.api).toBe("openai-completions");
    expect(gaotk?.checkModel).toBe("openskoob-nemotron-3-ultra-free");
    for (const m of gaotk?.models ?? []) {
      expect(m.id.startsWith("openskoob-"), `model=${m.id}`).toBe(true);
    }
  });

  it("历史厂商 endpoint 已下线(anthropic/openai/deepseek/codingplan 等)", () => {
    for (const id of ["anthropic", "openai", "google", "deepseek", "moonshot", "zhipu",
      "opencodeZen", "opencodeCodingPlan", "kimiCodingPlan"]) {
      expect(getEndpoint(id)).toBeUndefined();
    }
  });
});
