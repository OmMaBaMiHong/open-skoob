import { readFile } from "node:fs/promises";
import { beforeAll, afterAll, expect, it } from "vitest";
import { Hono } from "hono";
import { queryStrict } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { evaluateSubscriptions, listMembershipGroups, syncMembershipPlansFrom } from "./membership.js";
import { featureAccessAllowed, defaultFeatureMapping } from "./feature-registry.js";
import { createUserRoutes } from "./user-routes.js";
import { registerFreePlanRoutes } from "./free-plan-routes.js";
import { syncUserFromSub2api } from "@skoob/core/db";
let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("membership_configuration"); }, 60_000);
afterAll(async () => { if (pg) await pg.cleanup(); });
it("new paid Skoob plans unlock simulation without a manual entitlement edit, while free and expired subscriptions stay blocked", async () => {
  const plans = [
    { id: 9001, groupId: 9027, name: "新成章", price: 89, validityDays: 30, productName: "skoob", description: "" },
    { id: 9002, groupId: 9017, name: "Free", price: 0.1, validityDays: 36500, productName: "skoob", description: "" },
  ];
  await syncMembershipPlansFrom(plans);
  const subscriptions = (groupId: number, expiresAt = new Date(Date.now() + 86400000).toISOString()) =>
    [{ id: 9001, groupId, status: "active", plan: "upstream", expiresAt }];
  const need = defaultFeatureMapping()["novel.simulate"]!;
  const groups = await listMembershipGroups();
  expect(featureAccessAllowed(need, evaluateSubscriptions(subscriptions(9027), groups))).toBe(true);
  expect(featureAccessAllowed(need, evaluateSubscriptions(subscriptions(9017), groups))).toBe(false);
  expect(featureAccessAllowed(need, evaluateSubscriptions(subscriptions(9027, new Date(Date.now() - 1000).toISOString()), groups))).toBe(false);
  // 同步不能重新授予管理员已撤销的权益，也不能重新启用停用套餐。
  await queryStrict("UPDATE membership_group SET entitlements=ARRAY['models.use'],enabled=false WHERE group_id=9027", []);
  await syncMembershipPlansFrom(plans);
  const refreshed = await listMembershipGroups();
  expect(refreshed.filter(g => g.groupId === 9027)).toHaveLength(1);
  expect(refreshed.find(g => g.groupId === 9027)).toMatchObject({ entitlements: ["models.use"], enabled: false });
  expect(featureAccessAllowed(need, evaluateSubscriptions(subscriptions(9027), refreshed))).toBe(false);
  await queryStrict("DELETE FROM membership_group WHERE group_id IN (9027,9017)", []);
});
it("restores missing deployed mappings idempotently without overriding disabled groups", async () => {
  const subscription = { id: 118, groupId: 12, status: "active", plan: "upstream", expiresAt: new Date(Date.now() + 86400000).toISOString() };
  expect(evaluateSubscriptions([subscription], await listMembershipGroups()).isMember).toBe(false);
  const sql = await readFile(new URL("../../../../scripts/maintenance/restore-skoob-membership-groups.sql", import.meta.url), "utf8");
  await queryStrict(sql, []);
  expect(evaluateSubscriptions([subscription], await listMembershipGroups()).entitlements).toEqual(["hot_news.adapt", "world.simulate", "deai.rewrite"]);
  await queryStrict("UPDATE membership_group SET enabled=false, name='custom' WHERE group_id=12", []);
  await queryStrict(sql, []);
  const groups = await listMembershipGroups();
  expect(groups).toHaveLength(3);
  expect(groups.find(g => g.groupId === 12)).toMatchObject({ name: "custom", enabled: false });
  expect(evaluateSubscriptions([subscription], groups).isMember).toBe(false);
});



/* ── Admin 保存定价页展示文案（Admin 弹层表单走的同一条 PUT），匿名 free-plan 端点原样带出 ── */

const headers = (id: string) => ({ Authorization: "Bearer isolated-test-token", "X-Skoob-User": id, "Content-Type": "application/json" });
const app = () => {
  const hono = new Hono();
  registerFreePlanRoutes(hono);
  hono.route("/", createUserRoutes({ projectRoot: process.cwd(), loadProjectConfig: async () => ({ account: { sub2apiUrl: "https://relay.invalid" } }) as never }));
  return hono;
};
it("saves pricing display copy from the admin form and serves it on the anonymous free-plan endpoint", async () => {
  await syncUserFromSub2api({ id: 811, email: "admin@example.com", username: "test-811", role: "user" }, { isMember: false, plan: null, expiresAt: null });
  await queryStrict("UPDATE membership_group SET enabled=true, name='焚决会员-月卡' WHERE group_id=12", []);
  await queryStrict("UPDATE membership_group SET plan_code=NULL WHERE group_id IN (13,14)", []);
  // 非管理员一律 403。
  expect((await app().request("/api/v1/account/membership/groups/12", { method: "PUT", headers: headers("999"), body: JSON.stringify({ name: "x", entitlements: [], enabled: true }) })).status).toBe(403);
  // 套餐位不认识 / 文案行空白：整单拒绝，不写脏数据。
  const bad = (planCode: string, benefits: string[]) => app().request("/api/v1/account/membership/groups/12", {
    method: "PUT", headers: headers("811"),
    body: JSON.stringify({ name: "月卡", entitlements: ["hot_news.adapt"], enabled: true, planCode, benefits }),
  });
  expect((await bad("weekly", ["全自动创作"])).status).toBe(400);
  expect((await bad("month", ["  "])).status).toBe(400);
  // 管理员正常保存：权益 + 定价页展示字段一次落库。
  const put = await app().request("/api/v1/account/membership/groups/12", {
    method: "PUT", headers: headers("811"),
    body: JSON.stringify({
      name: "焚决会员-月卡", entitlements: ["hot_news.adapt", "world.simulate", "deai.rewrite"], enabled: true,
      planCode: "month", tagline: "把第一本书交给 Agent 工厂", price: 30, unit: "/月",
      benefits: ["全自动创作 · 六师 Agent 从意图卡、大纲到正文一路托管", "天魔脑洞与扫榜 · 选题灵感不断供"], featured: false,
    }),
  });
  expect(put.status).toBe(200);
  // 匿名定价页数据：只带展示字段，认领了套餐位的启用分组才出现。
  const payload = await (await app().request("/api/v1/account/free-plan")).json() as {
    plans: Array<{ groupId: number; planCode: string; name: string; tagline: string; price: number; unit: string; featured: boolean; benefits: string[] }>;
  };
  expect(payload.plans.map((plan) => plan.planCode)).toEqual(["month"]);
  expect(payload.plans[0]).toMatchObject({
    groupId: 12, planCode: "month", name: "焚决会员-月卡", tagline: "把第一本书交给 Agent 工厂",
    price: 30, unit: "/月", featured: false,
    benefits: ["全自动创作 · 六师 Agent 从意图卡、大纲到正文一路托管", "天魔脑洞与扫榜 · 选题灵感不断供"],
  });
});

it("serves distinct purchase IDs for three monthly tiers while preserving hidden legacy rights", async () => {
  await queryStrict("UPDATE membership_group SET plan_code=NULL", []);
  await queryStrict("INSERT INTO membership_group(group_id,name,entitlements,is_paid,plan_code) VALUES(17,'Free',ARRAY['brainstorm.read'],false,'free')", []);
  for (const [groupId, planId, price, name] of [[12, 2, 30, "启笔"], [22, 6, 69, "成章"], [23, 7, 99, "著作"]] as const) {
    const response = await app().request(`/api/v1/account/membership/groups/${groupId}`, {
      method: "PUT", headers: headers("811"),
      body: JSON.stringify({ name, planId, planCode: "month", price, enabled: true, entitlements: ["hot_news.adapt"], benefits: ["模型额度与会员权益"] }),
    });
    expect(response.status).toBe(200);
  }
  const { plans } = await (await app().request("/api/v1/account/free-plan")).json();
  expect(plans.map((p: { planId: number }) => p.planId)).toEqual([2, 6, 7]);
  expect((await listMembershipGroups()).find(g => g.groupId === 17)).toMatchObject({ planCode: "free", enabled: true, entitlements: ["brainstorm.read"] });
  const existing = (await listMembershipGroups()).find(g => g.groupId === 13)!;
  expect(existing.enabled).toBe(true);
  expect(evaluateSubscriptions([{ id: 1, groupId: 13, plan: "季卡", status: "active", expiresAt: new Date(Date.now() + 86400000).toISOString() }], [existing]).isMember).toBe(true);
  // 若依旧表单不传新字段时，保存说明不能清掉收银目标。
  const saved = await app().request("/api/v1/account/membership/groups/22", {
    method: "PUT", headers: headers("811"), body: JSON.stringify({ name: "成章", planCode: "month", price: 69, enabled: true, entitlements: ["hot_news.adapt"] }),
  });
  expect(saved.status).toBe(200);
  expect((await listMembershipGroups()).find(g => g.groupId === 22)?.planId).toBe(6);
});
