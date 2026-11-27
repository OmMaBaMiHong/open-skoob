import { readFile } from "node:fs/promises";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { syncUserFromSub2api, queryStrict, setPlatformConfig, getPlatformConfig, mergePreference } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { identityMiddleware, requireFeature, runAsUser, featureAllowedInContext } from "./auth-context.js";
import { FEATURE_MAPPING_CONFIG_KEY, defaultFeatureMapping, parseFeatureMapping, featureAccessAllowed } from "./feature-registry.js";
import { createDeAiRoutes } from "./deai-routes.js";
import { loadMembershipSnapshot } from "./membership.js";
import { readAutoRun, createCreationLoopRuntime } from "./creation-loop-routes.js";
import { createUserRoutes } from "./user-routes.js";

const upstream = vi.hoisted(() => vi.fn(async (auth: { accessToken: string }) => auth.accessToken === "test-852"
  ? [{ id: 1, plan: "test-paid", groupId: 851, status: "active", expiresAt: new Date(Date.now() + 3600000).toISOString() }]
  : []));
vi.mock("./sub2api-keys.js", async original => ({ ...await original<typeof import("./sub2api-keys.js")>(), listActiveSubscriptions: upstream }));
let pg: PgCatalogSchema;
beforeAll(async () => {
  pg = await createPgCatalogSchema("token_access");
  await syncUserFromSub2api({ id: 851, email: "free@example.com" });
  await syncUserFromSub2api({ id: 852, email: "member@example.com" });
  await syncUserFromSub2api({ id: 853, email: "admin@example.com" });
  await queryStrict("INSERT INTO membership_group(group_id,name,entitlements,is_paid,enabled) VALUES(851,'test-paid',ARRAY['world.simulate'],true,true)", []);
  for (const id of ["851", "852", "853"]) {
    const subscriptions = id === "852" ? [{ id: 1, groupId: 851, status: "active", expiresAt: new Date(Date.now()+3600000).toISOString() }] : [];
    await queryStrict("INSERT INTO membership_snapshot(user_id,subscriptions,synced_at) VALUES($1,$2,now())", [id, JSON.stringify(subscriptions)]);
  }
}, 60_000);
afterAll(async () => { if (pg) await pg.cleanup(); });

const headers = (id: string) => ({ Authorization: `Bearer test-${id}`, "X-Skoob-User": id, "Content-Type": "application/json" });
function app() {
  const app = new Hono();
  app.use("/api/v1/*", identityMiddleware);
  app.route("/", createDeAiRoutes({ projectRoot: "/tmp" }));
  app.route("/", createUserRoutes({ projectRoot: "/tmp", loadProjectConfig: async () => ({ account: { sub2apiUrl: "https://relay.invalid" } }) as never }));
  app.post("/api/v1/test/:feature", async c => await requireFeature(c, c.req.param("feature")) ?? c.json({ allowed: true }));
  return app;
}

it("opens only the requested capabilities and never makes omitted paid mappings public", () => {
  const mapping = parseFeatureMapping({}, new Set());
  for (const key of ["hotnews.adapt", "scan.report", "deai.check", "deai.rewrite.tool", "novel.orchestrated"]) expect(mapping[key]).toBe("login");
  // novel.auto（全自动）2026-10-20 起不设会员门，不再是功能清单项。
  expect(mapping).not.toHaveProperty("novel.auto");
  expect(mapping).not.toHaveProperty("novel.catalog.full");
  expect(mapping["novel.simulate"]).toBe("world.simulate");
  expect(mapping["templates.download"]).toBe("member:any");
  expect(mapping["models.managed"]).toBe("member:any");
  const stale = { loggedIn: true, isMember: true, entitlements: ["world.simulate"], stale: true };
  expect(featureAccessAllowed("login", stale)).toBe(true);
  expect(featureAccessAllowed("member:any", stale)).toBe(false);
});

it("allows a real authenticated nonmember to detect and rejects anonymous generation before validation", async () => {
  const a = app();
  for (const path of ["detect", "verdict", "perplexity", "rewrite", "zhuque"]) {
    expect((await a.request(`/api/v1/deai/${path}`, { method: "POST", body: "{}" })).status).toBe(401);
    // Empty content reaches normal validation rather than a membership wall.
    expect((await a.request(`/api/v1/deai/${path}`, { method: "POST", headers: headers("851"), body: "{}" })).status).toBe(400);
  }
  const local = await a.request("/api/v1/deai/detect", { method: "POST", headers: headers("851"), body: JSON.stringify({ content: "他推开门，屋里空无一人。" }) });
  expect(local.status).toBe(200);
  expect(await local.json()).toHaveProperty("detection");
  for (const feature of ["scan.report", "hotnews.adapt"]) {
    expect((await a.request(`/api/v1/test/${feature}`, { method: "POST", headers: headers("851") })).status).toBe(200);
    expect((await a.request(`/api/v1/test/${feature}`, { method: "POST" })).status).toBe(401);
  }
});

it("makes an admin mapping change apply to both the frontend flags and backend immediately", async () => {
  const a = app();
  expect((await a.request("/api/v1/test/templates.download", { method: "POST", headers: headers("851") })).status).toBe(403);
  expect(await runAsUser("851", () => featureAllowedInContext("novel.simulate"))).toBe(false);
  expect(await runAsUser("852", () => featureAllowedInContext("novel.simulate"))).toBe(true);
  expect((await a.request("/api/v1/test/templates.download", { method: "POST", headers: headers("852") })).status).toBe(200);
  const change = await a.request("/api/v1/account/membership/feature-mapping", { method: "PUT", headers: headers("853"), body: JSON.stringify({ features: { ...defaultFeatureMapping(), "scan.report": "member:any" } }) });
  expect(change.status).toBe(200);
  const flags = await (await a.request("/api/v1/account/membership/features", { headers: headers("851") })).json();
  expect(flags.features.find((f: { key: string }) => f.key === "scan.report").allowed).toBe(false);
  expect((await a.request("/api/v1/test/scan.report", { method: "POST", headers: headers("851") })).status).toBe(403);
  await setPlatformConfig(FEATURE_MAPPING_CONFIG_KEY, JSON.stringify(defaultFeatureMapping()));
  expect((await a.request("/api/v1/test/scan.report", { method: "POST", headers: headers("851") })).status).toBe(200);
});

it("persists the per-book auto-run switch for members and nonmembers alike", async () => {
  // 全自动不设会员门（用户裁决 2026-10-20）：按人按书的习惯开关人人可用。
  for (const id of ["851", "852"]) await mergePreference(id, "workbench", { autoRun: { mine: true } });
  expect(await readAutoRun("851", "mine")).toBe(true);
  expect(await readAutoRun("852", "mine")).toBe(true);
  const runtime = createCreationLoopRuntime({ projectRoot: "/tmp", foundation: {} as never, cycleAgent: {} as never, broadcast: () => {} });
  const a = new Hono(); a.use("/api/v1/*", identityMiddleware); a.route("/", runtime.app);
  const put = (id: string, on: boolean) => a.request("/api/v1/books/mine/creation-loop/auto-run", { method: "PUT", headers: headers(id), body: JSON.stringify({ autoRun: on }) });
  expect((await put("851", true)).status).toBe(200);
  expect((await put("851", false)).status).toBe(200);
  expect((await put("852", true)).status).toBe(200);
  expect(await readAutoRun("851", "mine")).toBe(false);
});

it("migrates persisted old gates and copy once with a recoverable backup, preserving prices and IDs", async () => {
  await queryStrict("DELETE FROM platform_config WHERE key='membership.token-access.before-20261001'", []);
  const old = { ...defaultFeatureMapping(), "scan.report": "hot_news.adapt", "deai.check": "deai.rewrite", "models.managed": "login" };
  await setPlatformConfig(FEATURE_MAPPING_CONFIG_KEY, JSON.stringify(old));
  await setPlatformConfig("membership.member-benefits.v1", JSON.stringify(["扫榜改编 · 爆款选题直接变书", "天工检测 · AI 味一键改写", "官方模型 · 自定义运营文案"]));
  await queryStrict("UPDATE membership_group SET price=69,plan_id=6,benefits=ARRAY['仿真与热点改编 · 推演角色剧情，把选题变成故事','天工检测与改写 · 检测 AI 味，辅助修改正文','扫榜与热点改编 · 榜单 AI 分析，热点改成你的小说','可用模型 · 测试模型'] WHERE group_id=851", []);
  const sql = await readFile(new URL("../../../core/src/db/migrations/120_membership_token_access.sql", import.meta.url), "utf8");
  await queryStrict(sql, []);
  const mapping = JSON.parse((await getPlatformConfig(FEATURE_MAPPING_CONFIG_KEY))!);
  expect(mapping["scan.report"]).toBe("login"); expect(mapping["models.managed"]).toBe("member:any");
  const backup = JSON.parse((await getPlatformConfig("membership.token-access.before-20261001"))!);
  expect(JSON.parse(backup.configs[FEATURE_MAPPING_CONFIG_KEY])).toEqual(old);
  const [group] = await queryStrict<{ price: string; plan_id: string; benefits: string[] }>("SELECT price,plan_id,benefits FROM membership_group WHERE group_id=851", []);
  expect(Number(group.price)).toBe(69); expect(Number(group.plan_id)).toBe(6);
  expect(group.benefits).toEqual(["仿真模拟 · 推演角色互动与剧情发展", "可用模型 · 测试模型"]);
  expect(JSON.parse((await getPlatformConfig("membership.member-benefits.v1"))!)).toEqual(["官方模型 · 自定义运营文案"]);
  await setPlatformConfig(FEATURE_MAPPING_CONFIG_KEY, JSON.stringify({ ...mapping, "scan.report": "member:any" }));
  await queryStrict(sql, []);
  expect(JSON.parse((await getPlatformConfig(FEATURE_MAPPING_CONFIG_KEY))!)["scan.report"]).toBe("member:any");
});

it("background membership uses actual expiry even after five minutes, and observes revocation", async () => {
  await queryStrict("UPDATE membership_snapshot SET synced_at=now()-interval '1 hour' WHERE user_id='852'", []);
  upstream.mockClear();
  expect((await loadMembershipSnapshot("852")).isMember).toBe(true);
  await runAsUser("852", async () => {
    expect(await featureAllowedInContext("novel.simulate")).toBe(true);
    await queryStrict("UPDATE membership_snapshot SET subscriptions='[]' WHERE user_id='852'", []);
    expect(await featureAllowedInContext("novel.simulate")).toBe(false);
  });
  expect(upstream).not.toHaveBeenCalled();
});
it("one action synchronizes membership once; a new request synchronizes again", async () => {
  upstream.mockClear();
  const a = new Hono(); a.use("*", identityMiddleware);
  a.get("/check", async c => {
    for (let i = 0; i < 3; i++) if (await requireFeature(c, "novel.simulate")) return c.json({ denied: true }, 403);
    return c.json({ ok: true });
  });
  expect((await a.request("/check", { headers: headers("852") })).status).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(1);
  expect((await a.request("/check", { headers: headers("852") })).status).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(2);
});
