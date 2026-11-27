import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ create: vi.fn(), chat: vi.fn(), user: vi.fn(), load: vi.fn(), keys: vi.fn() }));
vi.mock("@skoob/core", async original => ({
  ...await original<typeof import("@skoob/core")>(),
  diagnoseJevStyle: vi.fn().mockResolvedValue({ status: "unconfigured", issues: [], usage: null }),
  loadProjectConfig: mocks.load,
  effectiveModelConfig: mocks.user,
  resolveUserModels: vi.fn().mockResolvedValue({ serviceKey: "gaotk", defaultModel: "default-model" }),
  createLLMClient: mocks.create,
  chatCompletion: mocks.chat,
}));
vi.mock("./credential-adapter.js", () => ({ currentUserServiceKeys: mocks.keys }));
import { createDeAiRoutes } from "./deai-routes.js";
beforeEach(() => {
  vi.clearAllMocks();
  mocks.keys.mockResolvedValue({ "custom:judge": "dedicated-key", gaotk: "membership-key" });
  mocks.load.mockResolvedValue({ llm: { service: "gaotk", provider: "openai", baseUrl: "https://relay.test/v1", model: "default-model", apiKey: "membership-key", services: [] }, modelOverrides: { "deai-scorer": "old-project-model" } });
  mocks.user.mockResolvedValue({ overrides: { "deai-scorer": { model: "deepseek-flash", service: "custom:judge" } }, services: [{ service: "custom", name: "judge", baseUrl: "https://judge.test/v1", apiFormat: "chat", stream: false }] });
  mocks.create.mockReturnValue({});
  mocks.chat.mockResolvedValue({ content: "not a verdict" });
});
async function detect() {
  const app = createDeAiRoutes({ projectRoot: "/tmp", accessCheck: async () => null });
  await app.request("/api/v1/deai/verdict", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "他推开门，屋里没有人。".repeat(30), layers: ["judge"] }) });
}
it("uses the saved user judge route, endpoint and key instead of the project membership route", async () => {
  await detect();
  expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ model: "deepseek-flash", baseUrl: "https://judge.test/v1", apiKey: "dedicated-key", apiFormat: "chat", stream: false, extra: { thinking: { type: "disabled" } } }));
  expect(mocks.chat).toHaveBeenCalledWith(expect.anything(), "deepseek-flash", expect.any(Array), expect.anything());
});
it("retains the project judge route when the user has not set one", async () => {
  mocks.user.mockResolvedValue({ overrides: {}, services: [] });
  await detect();
  expect(mocks.chat).toHaveBeenCalledWith(expect.anything(), "old-project-model", expect.any(Array), expect.anything());
});
it("never borrows the deployment key when the user has no model key", async () => {
  mocks.keys.mockResolvedValue({});
  await detect();
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.chat).not.toHaveBeenCalled();
});
