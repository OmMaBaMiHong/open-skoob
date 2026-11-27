/**
 * 客户端本地运行时（SKOOB_RUNTIME=local）的登录引导：套餐目录补同步。
 *
 * 背景（线上 Bug）：会员判定全链路读本地库——`evaluateSubscriptions` 用本地
 * `membership_group` 匹配订阅快照，而建表迁移（055）不带种子行，唯一填充途径
 * 原是平台管理员在后台点「同步套餐」（platformAdminOnly）。客户端是普通用户的
 * 本机实例，永远没有管理员执行这个操作，本地表恒空 → 用户端看不到会员权益、
 * 天衍仿真等付费闸门一律 403（网页端走云端库所以正常）。
 *
 * 修复：首次登录引导里用当前登录用户自己的令牌补一次套餐目录同步（进程级 once，
 * 幂等，失败只告警不挡登录）。
 */
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { queryStrict } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { createLocalLoginBootstrap } from "./local-runtime.js";
import { evaluateSubscriptions, listMembershipGroups, loadMembershipSnapshot } from "./membership.js";
import { defaultFeatureMapping, featureAccessAllowed } from "./feature-registry.js";

let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("local_login_bootstrap"); }, 60_000);
afterAll(async () => { if (pg) await pg.cleanup(); });

/** 中转站在售套餐：两个 skoob 标记（付费月卡 + 免费档）+ 一个他站套餐（标记不符，不进表）。 */
const PLANS = [
  { id: 9001, name: "成章月卡", group_id: 9027, price: 89, validity_days: 30, product_name: "skoob", description: "会员月卡" },
  { id: 9002, name: "Free", group_id: 9017, price: 0.1, validity_days: 36500, product_name: "skoob", description: "" },
  { id: 9003, name: "他站套餐", group_id: 9018, price: 89, validity_days: 30, product_name: "other", description: "非 skoob 标记" },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** 按路径路由的中转站假响应：auth/me（用户 id 从 Bearer 令牌推）+ payment/plans（{code,message,data} 信封）。 */
function stubSub2api(plansResponder: () => Response | Promise<Response> = () => jsonResponse({ code: 0, message: "success", data: PLANS })) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    if (url.includes("/api/v1/auth/me")) {
      const id = Number(authorization.replace(/^Bearer\s+token-/iu, "")) || 777;
      return jsonResponse({ code: 0, message: "success", data: { id, email: `user-${id}@example.com`, username: `user-${id}`, avatar_url: "https://example.invalid/a.png" } });
    }
    if (url.includes("/api/v1/payment/plans")) return plansResponder();
    if (url.includes("/api/v1/subscriptions/active")) return jsonResponse({ code: 0, data: [{
      id: 1, group_id: 9027, status: "active", group: { name: "成章月卡" },
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    }] });
    return jsonResponse({ code: 404, message: "not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** 登录引导的依赖全部打桩：只测「套餐目录同步」这一步的落库与容错。 */
function bootstrap() {
  const syncUser = vi.fn(async () => {});
  const syncKeys = vi.fn(async () => ({}));
  const hook = createLocalLoginBootstrap({ sub2apiUrl: async () => "https://relay.invalid", syncUser, syncKeys });
  return { hook, syncUser, syncKeys };
}

const activeSubscription = (groupId: number) => [{ id: 1, groupId, status: "active", plan: "upstream", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }];

let warnSpy: ReturnType<typeof vi.spyOn> | null = null;
afterEach(async () => {
  vi.unstubAllGlobals();
  warnSpy?.mockRestore();
  warnSpy = null;
  await queryStrict("DELETE FROM membership_group WHERE group_id IN (9017,9027)", []);
});

it("首次登录把中转站套餐目录同步进本地库，付费订阅随即解锁天衍仿真", async () => {
  const fetchMock = stubSub2api();
  const { hook, syncUser, syncKeys } = bootstrap();
  await hook("token-777", "777");
  // 登录三步照旧走完：资料 + Key 对账没被新步骤挡下。
  expect(syncUser).toHaveBeenCalledTimes(1);
  expect(syncKeys).toHaveBeenCalledTimes(1);
  // 套餐目录入表：只收 skoob 标记且绑了分组的套餐（他站套餐被过滤）。
  const groups = await listMembershipGroups();
  expect(groups.map(g => g.groupId).sort()).toEqual([9017, 9027]);
  expect(groups.find(g => g.groupId === 9027)).toMatchObject({
    name: "成章月卡", isPaid: true, planCode: "month", planId: 9001, price: 89, unit: "/月", tagline: "会员月卡",
    entitlements: ["hot_news.adapt", "world.simulate", "deai.rewrite", "brainstorm.read", "hotboard.read", "templates.read", "models.use"],
  });
  expect(groups.find(g => g.groupId === 9017)).toMatchObject({ isPaid: false, planCode: "free", entitlements: [] });
  // 会员判定链：订阅匹配分组 → 含 world.simulate → 仿真硬闸放行。
  const need = defaultFeatureMapping()["novel.simulate"]!;
  const access = evaluateSubscriptions(activeSubscription(9027), groups);
  expect(access.isMember).toBe(true);
  expect(access.entitlements).toContain("world.simulate");
  expect(featureAccessAllowed(need, access)).toBe(true);
  expect(await loadMembershipSnapshot("777")).toMatchObject({ isMember: true, stale: false, plan: "成章月卡" });
  // 免费订阅发权益（此处为空）但不解锁付费闸。
  expect(featureAccessAllowed(need, evaluateSubscriptions(activeSubscription(9017), groups))).toBe(false);
  // 套餐目录是全局数据：同一进程第二个用户登录不再重复拉取。
  fetchMock.mockClear();
  await hook("token-778", "778");
  expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("/api/v1/payment/plans"))).toHaveLength(0);
});

it("密钥对账失败前已落会员目录及快照，真实会员不会显示 FREE", async () => {
  stubSub2api();
  const hook = createLocalLoginBootstrap({
    sub2apiUrl: async () => "https://relay.invalid", syncUser: async () => {},
    syncKeys: async () => { throw new Error("credential storage unavailable"); },
  });
  await expect(hook("token-777", "777")).rejects.toThrow("credential storage unavailable");
  expect(await loadMembershipSnapshot("777")).toMatchObject({ isMember: true, stale: false, plan: "成章月卡" });
});

it("重启后再次同步不覆盖管理员手工改过的权益与停用状态", async () => {
  stubSub2api();
  const first = bootstrap();
  await first.hook("token-777", "777");
  // 管理员（或本地排障）随后手工收权并停用该分组。
  await queryStrict("UPDATE membership_group SET entitlements=ARRAY['models.use'], enabled=false WHERE group_id=9027", []);
  // 重启 = 新进程 = 新的 bootstrap 实例；老安装用户下次启动首次认证请求即触发补同步。
  const restarted = bootstrap();
  await restarted.hook("token-777", "777");
  const groups = await listMembershipGroups();
  expect(groups.find(g => g.groupId === 9027)).toMatchObject({ entitlements: ["models.use"], enabled: false });
  expect(featureAccessAllowed(defaultFeatureMapping()["novel.simulate"]!, evaluateSubscriptions(activeSubscription(9027), groups))).toBe(false);
});

it("套餐拉取失败只告警，不挡登录三步，也不阻断下次重试", async () => {
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  // 非 2xx：unwrap 抛错。
  stubSub2api(() => jsonResponse({ code: 500, message: "boom" }, 500));
  const failed = bootstrap();
  await expect(failed.hook("token-777", "777")).resolves.toBeUndefined();
  expect(failed.syncUser).toHaveBeenCalledTimes(1);
  expect(failed.syncKeys).toHaveBeenCalledTimes(1);
  expect(warnSpy.mock.calls.flat().join("\n")).toContain("套餐目录同步失败");
  expect(await listMembershipGroups()).toHaveLength(0);
  // 网络错误：fetch 直接 reject，同样只告警。
  warnSpy.mockClear();
  stubSub2api(() => Promise.reject(new Error("network down")));
  const offline = bootstrap();
  await expect(offline.hook("token-777", "777")).resolves.toBeUndefined();
  expect(offline.syncUser).toHaveBeenCalledTimes(1);
  expect(warnSpy.mock.calls.flat().join("\n")).toContain("套餐目录同步失败");
  // 失败不置位：同进程换个用户登录即重试补同步（老安装用户下次启动也会重试）。
  stubSub2api();
  await offline.hook("token-778", "778");
  expect((await listMembershipGroups()).map(g => g.groupId).sort()).toEqual([9017, 9027]);
});
