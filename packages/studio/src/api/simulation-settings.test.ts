import { beforeEach, expect, it, vi } from "vitest";
import { effectiveAlgorithmConfig, getPlatformAlgorithmConfig, setPlatformAlgorithmConfig } from "@skoob/tianyan";
import { createSimulationSettingsRoutes, loadSimulationSettings, SIMULATION_CONFIG_KEY } from "./simulation-settings.js";

const store = vi.hoisted(() => ({ values: new Map<string, string>(), fail: false, admin: true }));
vi.mock("@skoob/core/db", () => ({
  getPlatformConfig: vi.fn(async (key: string) => { if (store.fail) throw new Error("db down"); return store.values.get(key) ?? null; }),
  setPlatformConfig: vi.fn(async (key: string, value: string) => { store.values.set(key, value); }),
}));
vi.mock("./auth-context.js", () => ({ isAdminRequest: async () => store.admin }));

beforeEach(() => { store.values.clear(); store.fail = false; store.admin = true; setPlatformAlgorithmConfig(null); });
const routes = createSimulationSettingsRoutes();
const put = (body: unknown) => routes.request("/api/v1/admin/simulation-settings", { method: "PUT", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

it("is empty by default so code defaults apply unchanged", async () => {
  const body = await (await routes.request("/api/v1/admin/simulation-settings")).json() as { config: unknown; defaults: { rounds: Record<string, number> } };
  expect(body.config).toBeNull();
  expect(body.defaults.rounds).toMatchObject({ worldview: 24, outline: 48, chapterPlan: 24, chapterWrite: 6 });
  expect(effectiveAlgorithmConfig(null)).toBeNull();
});

it("persists a platform layer that books still override per stage", async () => {
  expect((await put({ config: { platforms: [], stages: [{ stage: "outline", platform: "twitter", rounds: 30 }, { stage: "chapterWrite", platform: "reddit", rounds: 4 }] } })).status).toBe(200);
  expect(store.values.get(SIMULATION_CONFIG_KEY)).toContain("\"rounds\": 30");
  const effective = effectiveAlgorithmConfig(JSON.stringify({ platforms: [], stages: [{ stage: "outline", platform: "reddit", rounds: 12 }] }));
  expect(effective?.stages?.find((s) => s.stage === "outline")).toMatchObject({ platform: "reddit", rounds: 12 });
  expect(effective?.stages?.find((s) => s.stage === "chapterWrite")).toMatchObject({ rounds: 4 });
});

it("rejects non-admins and invalid rounds without touching the stored layer", async () => {
  store.admin = false;
  expect((await put({ config: { platforms: [] } })).status).toBe(403);
  store.admin = true;
  expect((await put({ config: { platforms: [], stages: [{ stage: "outline", platform: "twitter", rounds: -1 }] } })).status).toBe(400);
  expect(store.values.size).toBe(0);
  expect(getPlatformAlgorithmConfig()).toBeNull();
});

it("clears back to defaults with null and keeps the current layer on read failure", async () => {
  await put({ config: { platforms: [], stages: [{ stage: "outline", platform: "twitter", rounds: 30 }] } });
  store.fail = true;
  await loadSimulationSettings();
  expect(getPlatformAlgorithmConfig()?.stages?.[0]?.rounds).toBe(30);
  store.fail = false;
  await put({ config: null });
  await loadSimulationSettings();
  expect(getPlatformAlgorithmConfig()).toBeNull();
});
