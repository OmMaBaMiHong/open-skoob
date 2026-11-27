import { afterEach, describe, expect, it } from "vitest";
import { parseCapabilityRules, resolveRequestCapabilities, setCustomCapabilityRules } from "../llm/model-capabilities.js";

afterEach(() => setCustomCapabilityRules([]));

describe("厂商请求能力表：内置规则与改造前的分支逐条等价", () => {
  it("DeepSeek 官方：关思考参数 + 结构化走原生", () => {
    expect(resolveRequestCapabilities({ service: "deepseek", model: "deepseek-v4-flash" })).toMatchObject({
      ruleId: "deepseek-official", capabilities: { disableThinkingPatch: { thinking: { type: "disabled" } }, structuredViaNative: true } });
    expect(resolveRequestCapabilities({ service: "custom", model: "x", thinkingFormat: "deepseek" }).ruleId).toBe("deepseek-compat");
  });
  it("经中转站的 deepseek-*：只按模型名关思考，不改传输", () => {
    const r = resolveRequestCapabilities({ service: "gaotk", model: "deepseek-flash" });
    expect(r.ruleId).toBe("deepseek-family");
    expect(r.capabilities.structuredViaNative).toBeUndefined();
  });
  it("MiniMax：M2 只拆分思考（不发 thinking），M3 另外默认关思考；都走原生", () => {
    expect(resolveRequestCapabilities({ service: "minimax", model: "MiniMax-M2.5" }).capabilities).toEqual({ alwaysPatch: { reasoning_split: true }, nativeTransport: true });
    expect(resolveRequestCapabilities({ service: "minimax", model: "minimax-m3" }).capabilities.alwaysPatch).toEqual({ reasoning_split: true, thinking: { type: "disabled" } });
    expect(resolveRequestCapabilities({ service: "kkaiapi", model: "any" }).capabilities.nativeTransport).toBe(true);
  });
  it("不认识的模型不命中任何规则、不发额外参数", () => {
    expect(resolveRequestCapabilities({ service: "custom:111", model: "qwen3-max" })).toEqual({ capabilities: {} });
  });
  it("Kimi K3：关不掉思考，reasoning_effort=low 作降深替代；直连与中转同规则", () => {
    for (const baseUrl of ["https://api.moonshot.cn/v1", "https://lai.gaotk.com/v1", ""]) {
      const r = resolveRequestCapabilities({ service: "custom:k3", model: "kimi-k3", baseUrl });
      expect(r.ruleId).toBe("kimi-k3-thinking-off");
      expect(r.capabilities.disableThinkingPatch).toEqual({ reasoning_effort: "low" });
    }
    // K2.x 走 temperature 钉死那套，不吃 reasoning_effort（官方仅 K3 支持该参数）
    expect(resolveRequestCapabilities({ service: "moonshot", model: "kimi-k2.5" }).ruleId).toBeUndefined();
  });
  it("智谱早期 GLM 思考款保持关思考参数；glm-4-flash 等非思考款不命中", () => {
    for (const model of ["glm5", "glm-5.2", "glm-4.5", "GLM5-Air"]) {
      expect(resolveRequestCapabilities({ service: "custom:glm", model }).ruleId).toBe("zhipu-glm-thinking-off");
    }
    expect(resolveRequestCapabilities({ service: "custom:glm", model: "glm-4-flash" }).ruleId).toBeUndefined();
    expect(resolveRequestCapabilities({ service: "gaotk", model: "glm-5.4" }).ruleId).toBeUndefined();
  });
  it("GLM 5.3 系列共用智谱设置，直连、中转与自定义端点均不能关闭思考", () => {
    for (const service of ["zhipu", "zai", "gaotk", "custom:Glm"]) {
      for (const model of ["glm5.3", "glm-5.3", "glm-5.3-flash", "GLM-5.3-FlashX", "glm-5.3-flash-20261010", "z-ai/glm-5.3"]) {
        expect(resolveRequestCapabilities({ service, model }).capabilities).toMatchObject({
          alwaysPatch: { thinking: { type: "enabled" }, reasoning_effort: "max" },
          disableThinkingPatch: { reasoning_effort: "low" },
        });
      }
    }
  });
});

describe("后台追加规则", () => {
  it("保留显式开启思考的请求参数，并校验参数对象", () => {
    const enableThinkingPatch = { thinking: { type: "enabled" } };
    const { rules, errors } = parseCapabilityRules([{ id: "ds-on", match: { vendor: "deepseek" }, capabilities: { enableThinkingPatch } }]);
    expect(errors).toEqual([]);
    expect(rules[0]!.capabilities).toMatchObject({ enableThinkingPatch });
    expect(parseCapabilityRules([{ id: "bad-on", match: { vendor: "deepseek" }, capabilities: { enableThinkingPatch: "enabled" } }]).errors).toHaveLength(1);
  });
  it("追加规则优先于内置，新厂商加一行即生效", () => {
    const { rules, errors } = parseCapabilityRules([{ id: "qwen3", label: "通义 Qwen3", match: { model: "^qwen3" }, capabilities: { disableThinkingPatch: { enable_thinking: false } } }]);
    expect(errors).toEqual([]);
    setCustomCapabilityRules(rules);
    expect(resolveRequestCapabilities({ service: "custom:111", model: "qwen3-max" })).toEqual({ ruleId: "qwen3", ruleIds: ["qwen3"], capabilities: { disableThinkingPatch: { enable_thinking: false } } });
  });
  it("非法条目逐条报错，不拖垮其余规则", () => {
    const { rules, errors } = parseCapabilityRules([
      { id: "ok", match: { service: "x" }, capabilities: {} },
      { id: "no-match", match: {}, capabilities: {} },
      { id: "bad-regex", match: { model: "(" }, capabilities: {} },
      { id: "bad-patch", match: { service: "y" }, capabilities: { alwaysPatch: "nope" } },
    ]);
    expect(rules.map(r => r.id)).toEqual(["ok"]);
    expect(errors).toHaveLength(3);
  });
  it("厂商默认规则跨通道生效，型号规则覆盖同厂商默认，不受配置顺序影响", () => {
    const { rules, errors } = parseCapabilityRules([
      { id: "glm-default", match: { vendor: "zhipu" }, capabilities: { disableThinkingPatch: { thinking: { type: "disabled" } } } },
      { id: "glm-5.3", match: { vendor: "zhipu", model: "(?:^|/)glm-5\\.3" }, capabilities: { disableThinkingPatch: { reasoning_effort: "low" } } },
    ]);
    expect(errors).toEqual([]);
    setCustomCapabilityRules(rules);
    for (const service of ["zhipu", "zai", "gaotk", "custom:Glm"]) {
      expect(resolveRequestCapabilities({ service, model: "glm-5.2" }).ruleId).toBe("glm-default");
      expect(resolveRequestCapabilities({ service, model: "glm-5.3" })).toMatchObject({ ruleId: "glm-5.3", capabilities: { disableThinkingPatch: { reasoning_effort: "low" } } });
    }
    expect(resolveRequestCapabilities({ service: "zai", model: "new-model-alias" }).ruleId).toBe("glm-default");
    expect(resolveRequestCapabilities({ service: "gaotk", vendor: "another-vendor", model: "glm-5.3" }).ruleId).toBeUndefined();
    expect(resolveRequestCapabilities({ service: "gaotk", model: "plain-chat-model" }).ruleId).toBeUndefined();
  });
  it("不允许无效厂商字段被丢弃后扩大匹配范围", () => {
    const { rules, errors } = parseCapabilityRules([
      { id: "bad-vendor", match: { vendor: 123, model: "^glm" }, capabilities: {} },
      { id: "empty-vendor", match: { vendor: " ", model: "^glm" }, capabilities: {} },
    ]);
    expect(rules).toEqual([]);
    expect(errors).toHaveLength(2);
  });
  it("始终思考能力可保存布尔值，不接受字符串配置", () => {
    for (const thinkingAlwaysOn of [false, true]) {
      const { rules, errors } = parseCapabilityRules([{ id: "glm", match: { vendor: "zhipu" }, capabilities: { thinkingAlwaysOn } }]);
      expect(errors).toEqual([]);
      expect(rules[0]!.capabilities.thinkingAlwaysOn).toBe(thinkingAlwaysOn);
    }
    expect(parseCapabilityRules([{ id: "glm", match: { vendor: "zhipu" }, capabilities: { thinkingAlwaysOn: "true" } }]).errors).toHaveLength(1);
  });
});

describe("逐字段合并（不再第一条命中整体生效）", () => {
  it("自定义规则只改思考参数时，不会挡掉内置的协议级缓存能力", () => {
    const { rules } = parseCapabilityRules([{ id: "claude-no-think", match: { model: "^claude" }, capabilities: { disableThinkingPatch: { thinking: { type: "disabled" } } } }]);
    setCustomCapabilityRules(rules);
    const r = resolveRequestCapabilities({ service: "custom", model: "claude-sonnet-4-6", api: "anthropic-messages" });
    expect(r.ruleId).toBe("claude-no-think");
    expect(r.capabilities).toEqual({ disableThinkingPatch: { thinking: { type: "disabled" } }, enableThinkingPatch: { thinking: { type: "adaptive" } }, supportsPromptCaching: true });
    expect(r.ruleIds).toEqual(["claude-no-think", "claude-confirmed-adaptive", "anthropic-cache"]);
  });
  it("同一字段取优先级最高的规则", () => {
    const { rules } = parseCapabilityRules([{ id: "ds-override", match: { service: "deepseek" }, capabilities: { disableThinkingPatch: { enable_thinking: false } } }]);
    setCustomCapabilityRules(rules);
    const r = resolveRequestCapabilities({ service: "deepseek", model: "deepseek-v4-flash" });
    expect(r.capabilities.disableThinkingPatch).toEqual({ enable_thinking: false });
    expect(r.capabilities.structuredViaNative).toBe(true);
  });
});

describe("openai-responses prompt_cache_options 只给 gpt-5.6+", () => {
  const cacheOn = (model: string) =>
    resolveRequestCapabilities({ service: "openai", model, api: "openai-responses" }).capabilities.supportsPromptCaching === true;
  it.each(["gpt-5", "gpt-5.1", "gpt-5.5", "gpt-5-mini"])("%s 不发", (model) => expect(cacheOn(model)).toBe(false));
  it.each(["gpt-5.6", "gpt-5.6-mini", "openai/gpt-5.7", "gpt-5.10"])("%s 发", (model) => expect(cacheOn(model)).toBe(true));
});
