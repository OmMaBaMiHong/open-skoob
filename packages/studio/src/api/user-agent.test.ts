import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ avatar: null as any, configured: false, writes: vi.fn(), recall: vi.fn(async () => "本人私密偏好"), actor: "owner" }));
vi.mock("./auth-context.js", () => ({ identityOf: async () => ({ userId: "owner" }), currentIdentity: () => ({ userId: state.actor }) }));
vi.mock("@skoob/core", async original => ({ ...await original<typeof import("@skoob/core")>(), UserMemory: class { recall = state.recall; } }));
vi.mock("@skoob/core/db", () => ({
  readUser: async () => ({ email: "owner@example.com", username: "owner", preferences: { agentConfigured: state.configured } }),
  readUserAvatar: async () => state.avatar,
  requirePool: () => ({}),
  listBookParticipantAvatars: async () => state.avatar ? [state.avatar] : [],
  setUserAssistantProfileExtraKey: async (_uid: string, key: string, value: unknown) => { state.avatar.profileExtra = { ...state.avatar.profileExtra, [key]: value }; },
  upsertUserAvatar: async (input: any) => { state.avatar = { ...input, updatedAt: "2026-09-14" }; },
  queryStrict: async (sql: string, args: unknown[]) => { state.writes(sql, args); state.configured = true; return []; },
}));
import { createUserAgentRoutes, bookAvatarSimConfigs } from "./user-agent.js";
beforeEach(() => { state.avatar = null; state.configured = false; state.actor = "owner"; state.recall.mockClear(); state.writes.mockClear(); });
it("绑定进作品不授予书主读取其他成员账号偏好的权限", async () => {
  state.avatar = { uid: "personal", userId: "other", name: "军师", persona: "参与设定", profileExtra: {}, plotWeight: 85 };
  expect((await bookAvatarSimConfigs("book", 1, ["军师"]))[0]).toMatchObject({ agent_uid: "personal", name: "军师", memory_digest: "" });
  expect(state.recall).not.toHaveBeenCalled();
  state.actor = "other";
  expect((await bookAvatarSimConfigs("book", 1, []))[0]!.memory_digest).toContain("本人私密偏好");
});
it("distinguishes a lazily created default from an explicitly saved profile, even when unchanged", async () => {
  const app = createUserAgentRoutes({ projectRoot: "/unused" });
  const initial = await (await app.request("/api/v1/user-agent")).json();
  expect(initial.configured).toBe(false);
  const saved = await (await app.request("/api/v1/user-agent", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(initial.agent) })).json();
  expect(saved.configured).toBe(true);
  expect(state.writes.mock.calls[0][1]).toEqual(["owner"]);
  expect((await (await app.request("/api/v1/user-agent")).json()).configured).toBe(true);
});
it("recognizes a customized legacy profile without a new browser flag", async () => {
  const app = createUserAgentRoutes({ projectRoot: "/unused" });
  await app.request("/api/v1/user-agent");
  state.avatar.name = "已经设置的角色";
  expect((await (await app.request("/api/v1/user-agent")).json()).configured).toBe(true);
});
