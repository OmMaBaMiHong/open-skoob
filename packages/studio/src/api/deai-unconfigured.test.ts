import { expect, it, vi } from "vitest";
vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(), readDeaiScorer: async () => null }));
import { createDeAiRoutes } from "./deai-routes.js";
it("explains missing platform configuration instead of claiming an unverified scoring run", async () => {
  const app = createDeAiRoutes({ projectRoot: "/tmp", accessCheck: async () => null });
  const response = await app.request("/api/v1/deai/verdict", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "他沿着石阶走进山门。".repeat(30), layers: ["perplexity"] }) });
  const result = await response.json();
  expect(result.verdict.signals.find((s: { id: string }) => s.id === "perplexity")).toMatchObject({ status: "skipped", note: expect.stringContaining("未配置困惑度打分服务") });
  expect(result.coverage.analyzedChars).toBe(0);
});
