import { beforeEach, expect, it, vi } from "vitest";
import { isModelThinkingEnabled, setModelThinkingEnabled, setThinkingNodeOverrides, thinkingNodeOverrides } from "@skoob/core";
import { createModelThinkingRoutes, loadModelThinkingSetting, MODEL_THINKING_CONFIG_KEY } from "./model-thinking-settings.js";

const store = vi.hoisted(() => ({ values: new Map<string, string>(), fail: false, admin: true }));
vi.mock("@skoob/core/db", () => ({
  getPlatformConfig: vi.fn(async (key: string) => { if (store.fail) throw new Error("db down"); return store.values.get(key) ?? null; }),
  setPlatformConfig: vi.fn(async (key: string, value: string) => { store.values.set(key, value); }),
}));
vi.mock("./auth-context.js", () => ({ isAdminRequest: async () => store.admin }));

beforeEach(() => { store.values.clear(); store.fail = false; store.admin = true; setModelThinkingEnabled(false); setThinkingNodeOverrides({}); });
const put = (body: unknown) => createModelThinkingRoutes().request("/api/v1/admin/model-settings", { method: "PUT", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

it("defaults to thinking off when nothing is stored", async () => {
  const res = await createModelThinkingRoutes().request("/api/v1/admin/model-settings");
  expect(await res.json()).toMatchObject({ thinkingEnabled: false, thinkingNodes: {} });
});

it("persists the switch and applies it to the running process", async () => {
  expect((await put({ thinkingEnabled: true })).status).toBe(200);
  expect(store.values.get(MODEL_THINKING_CONFIG_KEY)).toBe("true");
  expect(isModelThinkingEnabled()).toBe(true);
  await put({ thinkingEnabled: false });
  expect(isModelThinkingEnabled()).toBe(false);
});

it("rejects non-admins and malformed bodies without changing the switch", async () => {
  store.admin = false;
  expect((await put({ thinkingEnabled: true })).status).toBe(403);
  store.admin = true;
  expect((await put({ thinkingEnabled: "yes" })).status).toBe(400);
  expect(isModelThinkingEnabled()).toBe(false);
  expect(store.values.size).toBe(0);
});

it("keeps the current value when the database read fails", async () => {
  setModelThinkingEnabled(false);
  store.fail = true;
  expect(await loadModelThinkingSetting()).toBe(false);
});

it("persists per-node overrides and rejects malformed ones", async () => {
  expect((await put({ thinkingEnabled: false, thinkingNodes: { "deconstruct.profiling": true } })).status).toBe(200);
  expect(thinkingNodeOverrides()).toEqual({ "deconstruct.profiling": true });
  expect(store.values.get("llm.thinking_nodes")).toBe('{"deconstruct.profiling":true}');
  expect((await put({ thinkingEnabled: false, thinkingNodes: { "x": "yes" } })).status).toBe(400);
  expect(thinkingNodeOverrides()).toEqual({ "deconstruct.profiling": true });
});

it("saves vendor request rules that take effect immediately, and rejects invalid ones", async () => {
  const { resolveRequestCapabilities, setCustomCapabilityRules } = await import("@skoob/core");
  const rule = { id: "qwen3", label: "通义 Qwen3", match: { model: "^qwen3" }, capabilities: { disableThinkingPatch: { enable_thinking: false } } };
  expect((await put({ thinkingEnabled: false, capabilityRules: [{ id: "bad", match: {} }] })).status).toBe(400);
  const res = await put({ thinkingEnabled: false, capabilityRules: [rule] });
  expect(res.status).toBe(200);
  expect(JSON.parse(store.values.get("llm.request_capabilities") ?? "[]")).toHaveLength(1);
  expect(resolveRequestCapabilities({ model: "qwen3-max" }).ruleId).toBe("qwen3");
  const body = await res.json() as { capabilityRules: { builtin: unknown[]; custom: unknown[] } };
  expect(body.capabilityRules.custom).toHaveLength(1);
  expect(body.capabilityRules.builtin.length).toBeGreaterThan(0);
  setCustomCapabilityRules([]);
});

it("round-trips vendor defaults and model overrides through the existing settings API", async () => {
  const { resolveRequestCapabilities, setCustomCapabilityRules } = await import("@skoob/core");
  const rules = [
    { id: "glm-default", match: { vendor: "zhipu" }, capabilities: { disableThinkingPatch: { thinking: { type: "disabled" } } } },
    { id: "glm-5.3", match: { vendor: "zhipu", model: "^glm-5\\.3" }, capabilities: { disableThinkingPatch: { reasoning_effort: "low" } } },
  ];
  try {
    const res = await put({ thinkingEnabled: false, capabilityRules: rules });
    expect(res.status).toBe(200);
    expect(JSON.parse(store.values.get("llm.request_capabilities") ?? "[]")).toMatchObject(rules);
    await loadModelThinkingSetting();
    expect(resolveRequestCapabilities({ service: "gaotk", model: "glm-5.3" }).capabilities.disableThinkingPatch).toEqual({ reasoning_effort: "low" });
    const read = await createModelThinkingRoutes().request("/api/v1/admin/model-settings");
    expect(await read.json()).toMatchObject({ capabilityRules: { custom: rules } });
  } finally { setCustomCapabilityRules([]); }
});
