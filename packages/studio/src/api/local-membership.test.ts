import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { mergePreference, queryStrict, readPreference, readUser } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { loadMembership, loadMembershipSnapshot, MEMBERSHIP_TTL_MS } from "./membership.js";

let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("local_membership"); }, 60_000);
afterAll(async () => { if (pg) await pg.cleanup(); });
afterEach(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await queryStrict("DELETE FROM user_preference WHERE user_id='777'", []); });

const paid = {
  loggedIn: true, isMember: true, plan: "已停售但仍有效的著作月卡",
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  entitlements: ["world.simulate", "models.use"], stale: false,
};
function cloud(body: unknown = paid) {
  vi.stubEnv("SKOOB_RUNTIME", "local"); vi.stubEnv("SKOOB_CLOUD_ORIGIN", "https://cloud.invalid");
  const mock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", mock); return mock;
}

it("本地目录为空、旧套餐停售仍使用云端的会员权益，缓存与账号镜像一致", async () => {
  const fetchMock = cloud();
  await mergePreference("777", "client_sync", { uploadToken: "existing-private-token" });
  expect(await loadMembership("777", "verified-token", "https://relay.invalid", true)).toEqual(paid);
  expect(await loadMembershipSnapshot("777")).toEqual(paid);
  expect(await readUser("777")).toMatchObject({ isMember: true, memberPlan: paid.plan });
  expect(await readPreference("777", "client_sync")).toMatchObject({ uploadToken: "existing-private-token", membership: paid });
  expect(fetchMock.mock.calls[0]?.[0]).toBe("https://cloud.invalid/api/v1/account/membership?refresh=1");
  const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
  expect(new Headers(init.headers).get("authorization")).toBe("Bearer verified-token");
  expect(new Headers(init.headers).get("x-skoob-user")).toBe("777");
  await loadMembership("777", "verified-token", "https://relay.invalid");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("云端返回非会员时不按套餐名称或旧本地状态自行升级", async () => {
  const free = { ...paid, isMember: false, plan: null, expiresAt: null, entitlements: [] };
  cloud(free);
  expect(await loadMembership("777", "verified-token", "https://relay.invalid", true)).toEqual(free);
  expect(await loadMembershipSnapshot("777")).toEqual(free);
});

it("后台执行保留已确认的有效订阅，五分钟后前台重新同步，订阅到期撤权", async () => {
  const mock = cloud({ ...paid, isMember: false, plan: null, expiresAt: null, entitlements: [] });
  await mergePreference("777", "client_sync", { membership: paid, membershipSyncedAt: Date.now() - MEMBERSHIP_TTL_MS });
  expect(await loadMembershipSnapshot("777")).toEqual(paid);
  expect(await loadMembership("777", "verified-token", "https://relay.invalid")).toMatchObject({ isMember: false, stale: false, entitlements: [] });
  expect(mock).toHaveBeenCalledTimes(1);
  await mergePreference("777", "client_sync", { membership: { ...paid, expiresAt: new Date(Date.now() - 1000).toISOString() }, membershipSyncedAt: Date.now() });
  expect(await loadMembershipSnapshot("777")).toMatchObject({ isMember: false, entitlements: [] });
});

it("网络失败或非法响应不覆盖已确认镜像", async () => {
  const fetchMock = cloud();
  await loadMembership("777", "verified-token", "https://relay.invalid", true);
  fetchMock.mockRejectedValueOnce(new Error("network down"));
  expect(await loadMembership("777", "verified-token", "", true)).toMatchObject({ stale: true, isMember: false });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(await loadMembershipSnapshot("777")).toEqual(paid);
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ...paid, entitlements: "invalid" })));
  expect(await loadMembership("777", "verified-token", "", true)).toMatchObject({ stale: true, isMember: false });
  expect(await loadMembershipSnapshot("777")).toEqual(paid);
});
