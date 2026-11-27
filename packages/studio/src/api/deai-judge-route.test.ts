import { expect, it, vi } from "vitest";
const calls = vi.hoisted(() => ({ chat: vi.fn() }));
vi.mock("@skoob/core", async importOriginal => ({
  ...await importOriginal<typeof import("@skoob/core")>(),
  diagnoseJevStyle: vi.fn().mockResolvedValue({ status: "unconfigured", issues: [], usage: null }),
  loadProjectConfig: vi.fn().mockResolvedValue({ llm: { baseUrl: "http://model.test/v1", model: "deepseek-v4-flash" } }),
  resolveOverrideConfig: vi.fn().mockReturnValue({ model: "deepseek-v4-flash", config: {} }),
  resolveUserModels: vi.fn().mockResolvedValue({ serviceKey: "gaotk", defaultModel: "default-model" }),
  createLLMClient: vi.fn().mockReturnValue({}),
  chatCompletion: calls.chat,
}));
vi.mock("./credential-adapter.js", () => ({ currentUserServiceKeys: async () => ({ gaotk: "user-key" }) }));
import { createDeAiRoutes } from "./deai-routes.js";
it("requests structured judge output and retains invalid model responses as a failed signal", async () => {
  calls.chat.mockResolvedValue({ content: "no verdict" });
  const app = createDeAiRoutes({ projectRoot: "/tmp", accessCheck: async () => null });
  const response = await app.request("/api/v1/deai/verdict", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "他推开门，屋里没有人。".repeat(30), layers: ["judge"] }) });
  expect(response.status).toBe(200);
  expect(calls.chat).toHaveBeenCalledWith(expect.anything(), "deepseek-v4-flash", expect.any(Array), expect.objectContaining({ responseFormat: { type: "json_object" } }));
  expect((await response.json()).verdict.signals).toContainEqual(expect.objectContaining({ id: "judge", status: "failed", value: null }));
});
