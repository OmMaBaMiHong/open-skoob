import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ create: vi.fn(), chat: vi.fn(), user: vi.fn(), load: vi.fn(), identities: [] as Array<string | null>, cache: new Map<string, unknown>(), saved: vi.fn() }));
vi.mock("@skoob/core", async original => ({
  ...await original<typeof import("@skoob/core")>(),
  diagnoseJevStyle: vi.fn().mockResolvedValue({ status: "unconfigured", issues: [], usage: null }),
  loadProjectConfig: mocks.load,
  effectiveModelConfig: mocks.user,
  resolveUserModels: vi.fn().mockResolvedValue({ serviceKey: "gaotk", defaultModel: "default-model" }),
  createLLMClient: mocks.create,
  chatCompletion: mocks.chat,
}));
vi.mock("./platform-identity.js", () => ({ platformOwnerId: async () => "1" }));
vi.mock("./credential-adapter.js", async () => {
  const { currentIdentity } = await import("./auth-context.js");
  return { currentUserServiceKeys: async () => { mocks.identities.push(currentIdentity().userId ?? null); return { gaotk: `key-${currentIdentity().userId}` }; } };
});
vi.mock("./deai-verdict-cache.js", async original => ({
  ...await original<typeof import("./deai-verdict-cache.js")>(),
  readVerdictCache: async (key: string) => mocks.cache.get(key) ?? null,
  writeVerdictCache: async (key: string, payload: unknown) => { mocks.cache.set(key, payload); },
}));
vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(), saveDeaiRecord: mocks.saved }));
import { runAsUser } from "./auth-context.js";
import { createDeAiRoutes } from "./deai-routes.js";

const verdict = JSON.stringify({ aiProbability: 0.2, confidence: "high", evidence: [], segments: [] });
beforeEach(() => {
  vi.clearAllMocks(); mocks.identities.length = 0; mocks.cache.clear();
  mocks.load.mockResolvedValue({ llm: { service: "gaotk", provider: "openai", baseUrl: "https://relay.test/v1", model: "deepseek-flash", apiKey: "k", services: [] }, modelOverrides: {} });
  mocks.user.mockResolvedValue({ overrides: {}, services: [] });
  mocks.create.mockReturnValue({});
  mocks.chat.mockResolvedValue({ content: verdict, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
});
const detect = async () => runAsUser("alice", async () => (await createDeAiRoutes({ projectRoot: "/tmp", accessCheck: async () => null })
  .request("/api/v1/deai/verdict", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "他推开门，屋里没有人。".repeat(30), layers: ["judge"] }) })).json());

// 基础检测按量开放：审校消耗触发用户自己的 Token。
it("resolves the judge route and key as the detecting user", async () => {
  await detect();
  expect(mocks.identities.length).toBeGreaterThan(0);
  expect(mocks.identities.every((id) => id === "alice")).toBe(true);
});

it("serves a repeated detection of the same text from cache without calling the model again", async () => {
  const first = await detect();
  const callsAfterFirst = mocks.chat.mock.calls.length;
  expect(callsAfterFirst).toBeGreaterThan(0);
  expect(mocks.cache.size).toBe(1);
  const second = await detect();
  expect(mocks.chat.mock.calls.length).toBe(callsAfterFirst);
  expect(second.cached).toBe(true);
  expect(second.verdict).toEqual(first.verdict);
});

it("does not cache a result whose judge layer failed", async () => {
  mocks.chat.mockRejectedValue(new Error("Request timed out."));
  await detect();
  expect(mocks.cache.size).toBe(0);
});
