import { afterEach, beforeEach, expect, it, vi } from "vitest";
const values = vi.hoisted(() => new Map<string, string>());
const database = vi.hoisted(() => ({ failingKeys: new Set<string>() }));
vi.mock("@skoob/core/db", () => ({ getPlatformConfig: async (key: string) => {
  if (database.failingKeys.has(key)) throw new Error("database unavailable");
  return values.get(key) ?? null;
},
  setPlatformConfig: async (key: string, value: string) => { values.set(key, value); } }));
beforeEach(() => { values.clear(); database.failingKeys.clear(); vi.resetModules(); });
afterEach(() => { vi.useRealTimers(); });
it("starts free aggregated search by default and never forwards legacy provider credentials", async () => {
  values.set("agent.search_provider", "bocha"); values.set("agent.search_api_key", "legacy-bocha-secret");
  const { getTianmoSettings } = await import("./tianmo-settings.js");
  expect(await getTianmoSettings()).toMatchObject({ searchProvider: "public", searchApiKey: "" });
  expect(values.get("agent.search_api_key")).toBe("legacy-bocha-secret");
});
it("binds native credentials to their provider and never transfers a saved key on a provider change", async () => {
  const { getTianmoSettings, setTianmoSetting } = await import("./tianmo-settings.js");
  await setTianmoSetting("searchProvider", "tavily"); await setTianmoSetting("searchApiKey", "tavily-private");
  expect(await getTianmoSettings()).toMatchObject({ searchProvider: "tavily", searchApiKey: "tavily-private" });
  await setTianmoSetting("searchProvider", "brave");
  expect(await getTianmoSettings()).toMatchObject({ searchProvider: "brave", searchApiKey: "" });
  await setTianmoSetting("searchProvider", "tavily");
  expect(await getTianmoSettings()).toMatchObject({ searchApiKey: "tavily-private" });
});
it("rejects retired provider selection explicitly", async () => {
  const { setTianmoSetting } = await import("./tianmo-settings.js");
  await expect(setTianmoSetting("searchProvider", "baidu")).rejects.toThrow(/原生|native/i);
});
it("binds a credential write to its requested provider even after the selected provider changes", async () => {
  const { setTianmoSetting, getTianmoSettings } = await import("./tianmo-settings.js");
  await setTianmoSetting("searchProvider", "tavily");
  await setTianmoSetting("searchProvider", "brave");

  await setTianmoSetting("searchApiKey", "tavily-private", "tavily");

  expect(values.get("agent.native_search_api_key.tavily")).toBe("tavily-private");
  expect(values.get("agent.native_search_api_key.brave")).toBeUndefined();
  expect(await getTianmoSettings()).toMatchObject({ searchProvider: "brave", searchApiKey: "" });
});
it("rejects an invalid credential provider without writing the key", async () => {
  const { setTianmoSetting } = await import("./tianmo-settings.js");

  await expect(setTianmoSetting("searchApiKey", "private", "baidu")).rejects.toThrow(/原生|native/i);

  expect(values.has("agent.native_search_api_key.baidu")).toBe(false);
});
it("fails closed as one native settings pair when the selected credential read fails after cache expiry", async () => {
  values.set("agent.native_search_provider", "tavily");
  values.set("agent.native_search_api_key.tavily", "tavily-private");
  const { getTianmoSettings } = await import("./tianmo-settings.js");
  expect(await getTianmoSettings()).toMatchObject({ searchProvider: "tavily", searchApiKey: "tavily-private" });

  vi.useFakeTimers();
  vi.setSystemTime(new Date(Date.now() + 60_001));
  database.failingKeys.add("agent.native_search_api_key.tavily");
  const refreshed = await getTianmoSettings();

  expect(refreshed.searchProvider).toBe("unavailable");
  expect(refreshed.searchApiKey).toBe("");
  expect(values.get("agent.native_search_api_key.tavily")).toBe("tavily-private");
});
it("keeps the existing general-settings fallback when an unrelated database read fails", async () => {
  values.set("agent.native_search_provider", "tavily");
  values.set("agent.native_search_api_key.tavily", "tavily-private");
  database.failingKeys.add("tianmo.collect_interval_minutes");

  const { getTianmoSettings } = await import("./tianmo-settings.js");
  const settings = await getTianmoSettings();

  expect(settings.collectIntervalMinutes).toBe(120);
  expect(settings.searchProvider).toBe("tavily");
  expect(settings.searchApiKey).toBe("tavily-private");
});
