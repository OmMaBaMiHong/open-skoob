import { afterEach, beforeEach, expect, it } from "vitest";
import {
  setModelThinkingEnabled, setThinkingNodeOverrides, setCustomCapabilityRules, withLlmCallScope, withRequestThinkingOverride,
  type SkoobNativeModel,
} from "@skoob/core";
import { resolveNativeRequestOptions } from "./request-options.js";
import { nativeModelBindingId } from "./context.js";

const resetPolicy = () => { setModelThinkingEnabled(false); setThinkingNodeOverrides({}); setCustomCapabilityRules([]); };
beforeEach(resetPolicy);
afterEach(resetPolicy);
const model: SkoobNativeModel = { id: "deepseek-flash", api: "openai-completions", baseUrl: "https://fixture.invalid/v1",
  reasoning: false, contextWindow: 128000, maxTokens: 16384 };
const defaults = { temperature: 0.7, maxTokens: 24576, thinkingBudget: 0, extra: {} };

it("forwards explicit Anthropic model parameters without reusing the estimation fallback", () => {
  const selected = { ...model, id: "claude-sonnet-4-5", api: "anthropic-messages" as const, outputLimitKnown: false };
  const options = withRequestThinkingOverride(true, () => resolveNativeRequestOptions({ service: "anthropic", model: selected,
    defaults: { ...defaults, extra: { max_tokens: 12345, thinking: { type: "enabled", budget_tokens: 1234 } } } }));
  expect(options).toMatchObject({ maxTokens: 12345, payloadPatch: { thinking: { type: "enabled", budget_tokens: 1234 } } });
  expect(options.payloadPatch).not.toHaveProperty("max_tokens");
  expect(resolveNativeRequestOptions({ service: "anthropic", model: selected, defaults }).maxTokens).toBeUndefined();
});

it("inherits temperature and thinking policy without converting parent or model metadata into an output limit", () => {
  const options = resolveNativeRequestOptions({ service: "gaotk", model, defaults, temperature: 0.3 });
  expect(options).toEqual({ temperature: 0.3, thinkingLevel: "off", payloadPatch: { thinking: { type: "disabled" } } });
  expect(resolveNativeRequestOptions({ service: "gaotk", model })).toEqual({ thinkingLevel: "off", payloadPatch: { thinking: { type: "disabled" } } });
  expect(resolveNativeRequestOptions({ service: "gaotk", model, defaults, maxTokens: 50000 }).maxTokens).toBe(50000);
});

it("uses the original node thinking choice without turning parent defaults into a numeric budget or medium effort", () => {
  setThinkingNodeOverrides({ "audit.fixture": true });
  const options = withLlmCallScope({ node: "audit.fixture" }, () => resolveNativeRequestOptions({ service: "gaotk", model,
    defaults: { ...defaults, thinkingBudget: 2048 } }));
  expect(options).toEqual({ temperature: 0.7, thinkingLevel: "inherit", payloadPatch: { thinking: { type: "enabled" } } });
  expect(resolveNativeRequestOptions({ service: "gaotk", model }).thinkingLevel).toBe("off");
  setModelThinkingEnabled(true);
  expect(resolveNativeRequestOptions({ service: "gaotk", model })).toEqual({ thinkingLevel: "inherit", payloadPatch: { thinking: { type: "enabled" } } });
});

it.each([false, true])("preserves the request thinking=%s choice and keeps explicit model extra", thinking => {
  setModelThinkingEnabled(!thinking);
  const options = withRequestThinkingOverride(thinking, () => resolveNativeRequestOptions({ service: "gaotk", model,
    defaults: { ...defaults, thinkingBudget: 2048, extra: { reasoning_effort: "low" } } }));
  expect(options).toEqual({ temperature: 0.7, thinkingLevel: thinking ? "inherit" : "off",
    payloadPatch: { reasoning_effort: "low", thinking: { type: thinking ? "enabled" : "disabled" } } });
});

it.each([false, true])("preserves generic Responses thinking=%s without adding a numeric budget", thinking => {
  const selected = { ...model, id: "custom-reasoner", api: "openai-responses" as const, reasoning: true };
  const options = withRequestThinkingOverride(thinking, () => resolveNativeRequestOptions({ service: "custom", model: selected,
    defaults: { ...defaults, thinkingBudget: 2048 } }));
  expect(options).toEqual({ temperature: 0.7, thinkingLevel: thinking ? "inherit" : "off",
    payloadPatch: { thinking: { type: thinking ? "enabled" : "disabled" } } });
});

it("prefers model capability patches to the generic Responses switch mapping", () => {
  setCustomCapabilityRules([{ id: "responses-fixture", label: "fixture", match: { model: "^custom-reasoner$" },
    capabilities: { enableThinkingPatch: { reasoning_effort: "max" }, disableThinkingPatch: { reasoning_effort: "none" } } }]);
  for (const thinking of [false, true]) {
    const options = withRequestThinkingOverride(thinking, () => resolveNativeRequestOptions({ service: "custom",
      model: { ...model, id: "custom-reasoner", api: "openai-responses", reasoning: true } }));
    expect(options.payloadPatch).toEqual({ reasoning_effort: thinking ? "max" : "none" });
  }
});

it("preserves a user-supplied protocol-required Anthropic budget without inventing a platform budget", () => {
  const extra = { thinking: { type: "enabled", budget_tokens: 1234 }, output_config: { effort: "low" } };
  const options = withRequestThinkingOverride(true, () => resolveNativeRequestOptions({ service: "anthropic",
    model: { ...model, id: "claude-fixture", api: "anthropic-messages" }, defaults: { ...defaults, thinkingBudget: 2048, extra } }));
  expect(options).toEqual({ temperature: 0.7, thinkingLevel: "inherit", payloadPatch: extra });
});

it("uses the existing fixed-temperature and custom capability rules and rejects payload fields that could replace task authority", () => {
  setCustomCapabilityRules([{ id: "fixture", label: "fixture", match: { service: "fixture" },
    capabilities: { alwaysPatch: { reasoning_split: true }, disableThinkingPatch: { enable_thinking: false } } }]);
  expect(resolveNativeRequestOptions({ service: "fixture", model: { ...model, id: "kimi-k2.5" }, temperature: 0.3 }))
    .toMatchObject({ temperature: 1, payloadPatch: { reasoning_split: true, enable_thinking: false } });
  expect(() => resolveNativeRequestOptions({ service: "gaotk", model, defaults: { ...defaults, extra: { tools: [] } } }))
    .toThrow("SUBTASK_REQUEST_POLICY_UNSUPPORTED: tools");
});

it("separates task bindings when the effective thinking policy, temperature or output reserve changes", () => {
  const options = resolveNativeRequestOptions({ service: "gaotk", model, defaults });
  const original = nativeModelBindingId("gaotk", { ...model, requestOptions: options });
  for (const update of [{ temperature: 0.3 }, { maxTokens: 6000 }, { thinkingLevel: "inherit" as const }]) {
    expect(nativeModelBindingId("gaotk", { ...model, requestOptions: { ...options, ...update } })).not.toBe(original);
  }
});
