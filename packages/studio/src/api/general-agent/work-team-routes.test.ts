import { expect, it, vi } from "vitest";
import { GeneralAgentError } from "@skoob/core/db";
import { createGeneralAgentRoutes, type GeneralAgentRouteDependencies } from "./routes.js";

it("reads a team through the original owned session and does not expose recovery input snapshots", async () => {
  const sessionProtocol = vi.fn(async (owner: string) => { if (owner !== "author") throw new GeneralAgentError("NOT_FOUND", "会话不存在", 404); return "general"; });
  const listTeams = vi.fn(async () => [{ id: "team", sessionId: "session", members: [] }]);
  const listTasks = vi.fn(async () => [{ id: "task", status: "completed", summary: "已保存镜头", context: { privateRecovery: true } }]);
  const listMessages = vi.fn(async () => [{ id: "report", kind: "report", content: "已保存镜头" }]);
  const app = createGeneralAgentRoutes({ store: { sessionProtocol }, workTeams: { listTeams, listTasks, listMessages },
    identify: async context => ({ userId: context.req.header("X-Test-Owner") ?? null }), notify() {},
  } as unknown as GeneralAgentRouteDependencies);
  const path = "/api/v1/general-agent/sessions/session/work-team";
  expect((await app.request(path)).status).toBe(401);
  expect((await app.request(path, { headers: { "X-Test-Owner": "stranger" } })).status).toBe(404);
  expect(listTeams).not.toHaveBeenCalled();
  const response = await app.request(path, { headers: { "X-Test-Owner": "author" } });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ teams: [expect.objectContaining({ id: "team", tasks: [expect.not.objectContaining({ context: expect.anything() })], messages: [expect.objectContaining({ id: "report" })] })] });
  expect(listTeams).toHaveBeenCalledWith("author", "session");
  expect(listTasks).toHaveBeenCalledWith("author", "team");
});
