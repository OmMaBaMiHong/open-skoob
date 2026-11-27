import { describe, expect, it } from "vitest";
import { createDeAiRoutes } from "./deai-routes.js";

describe("manual TianGong configured access gate", () => {
  it.each(["detect", "verdict", "perplexity", "rewrite"])("blocks configured denials before executing %s", async path => {
    const app = createDeAiRoutes({ projectRoot: "/tmp", accessCheck: async c => c.json({ error: "MEMBERSHIP_REQUIRED" }, 403) });
    const response = await app.request(`/api/v1/deai/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "测试正文。" }) });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "MEMBERSHIP_REQUIRED" });
  });
  it("allows authorized users to explicitly run local detection", async () => {
    const app = createDeAiRoutes({ projectRoot: "/tmp", accessCheck: async () => null });
    const response = await app.request("/api/v1/deai/detect", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "他推开门。屋里没有人。" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty("detection");
  });
});
