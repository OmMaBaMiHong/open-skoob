import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStudioServer } from "./server.js";
import { queryStrict, syncUserFromSub2api, readUser, invalidateAssetCache } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { evaluateSubscriptions, loadMembership, type MembershipGroup } from "./membership.js";
import { assetAccessGate, graphAccessGate, agentAccessGate, canEditResource } from "./resource-access.js";
import { identityOf, installSub2apiResolver, requireEntitlement } from "./auth-context.js";
import { safeOAuthReturn, issueOAuthHandoff, consumeHandoff } from "./oauth-handoff.js";
import { createTianyanRoutes } from "./tianyan-routes.js";
import { createUserRoutes } from "./user-routes.js";
import { registerCoverRoutes } from "./cover-routes.js";
import { createTianwangLibraryRoutes } from "./tianwang-library.js";

const future = new Date(Date.now() + 86400_000).toISOString();
const groups: MembershipGroup[] = [{ groupId: 12, name: "月卡", enabled: true, entitlements: ["hot_news.adapt"] }];
const subscription = { id: 1, groupId: 12, plan: "arbitrary-name", status: "active", expiresAt: future };
const asUser = (id: string) => ({ Authorization: "Bearer test-token", "X-Skoob-User": id });

describe("平台权益与用户隔离", () => {
  let pg: PgCatalogSchema;
  beforeAll(async () => {
    pg = await createPgCatalogSchema("platform_access");
    await syncUserFromSub2api({ id: "alice", email: "admin@example.com", username: "alice", role: "admin" });
    await syncUserFromSub2api({ id: "bob" });
    await queryStrict("INSERT INTO membership_group(group_id,name,entitlements) VALUES (12,'月卡',ARRAY['hot_news.adapt'])", []);
    await queryStrict("INSERT INTO book(slug,title,config,owner_user_id) VALUES ('alice-book','private','{}','alice')", []);
    await queryStrict(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status)
      VALUES ('book','public-book','public',NULL,'public','approved'),
             ('agent','private-template','private','alice','private','approved'),
             ('genre','public-genre','public',NULL,'public','approved')`, []);
    await queryStrict("INSERT INTO agent(uid,name,origin) VALUES ('alice-agent','private-agent','book:alice-book')", []);
  }, 60_000);
  afterAll(async () => { await pg.cleanup(); });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("两个流派目录共用按用户隔离的元数据查询，不初始化图谱", async () => {
    await queryStrict(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status)
      VALUES ('genre','alice-private-genre','private','alice','private','pending')`);
    await queryStrict("UPDATE asset SET cover_url='/api/v1/covers/file/asset/1' WHERE slug='public-genre'");
    const root = await mkdtemp(join(tmpdir(), "skoob-genre-directory-"));
    const stats = vi.fn(async () => []);
    try {
      const config = { version: "0.1.0", name: "genre-directory", language: "zh", llm: { provider: "openai", service: "custom", configSource: "env", baseUrl: "https://example.invalid/v1", apiKey: "test-only", model: "test", temperature: 0.7, stream: false, apiFormat: "chat", thinkingBudget: 0 }, daemon: { schedule: { radarCron: "0 */6 * * *", writeCron: "*/15 * * * *" }, maxConcurrentBooks: 1, chaptersPerCycle: 1, retryDelayMs: 30000, cooldownAfterChapterMs: 0, maxChaptersPerDay: 50 }, modelOverrides: {}, notify: [] };
      const app = createStudioServer(config as never, root, { authRequired: true, tianyanEngine: { graphBuilder: { listGenreClusterStats: stats } } as never });
      const anonymous = await app.request("/api/v1/genres/cards");
      expect(anonymous.status).toBe(200); expect(anonymous.headers.get("cache-control")).toBe("private, no-cache");
      const cards = (await anonymous.json()).genres;
      expect(cards.map((g: { id: string }) => g.id)).toContain("public-genre");
      expect(cards.map((g: { id: string }) => g.id)).not.toContain("alice-private-genre");
      expect(cards.find((g: { id: string }) => g.id === "public-genre").coverUrl).toBe("/api/v1/covers/file/asset/1?thumb=1");
      const owner = await app.request("/api/v1/genres/cards", { headers: asUser("alice") });
      expect((await owner.json()).genres.map((g: { id: string }) => g.id)).toContain("alice-private-genre");
      expect(stats).not.toHaveBeenCalled();
      const legacy = await app.request("/api/v1/genres", { headers: asUser("alice") });
      expect(legacy.status).toBe(200);
      expect((await legacy.json()).genres.map((g: { id: string }) => g.id)).toContain("alice-private-genre");
      expect(stats).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("技能摘要与全文ID一致，省去正文且保留私有范围和解析诊断", async () => {
    const body = "完整创作规则".repeat(300);
    const [own] = await queryStrict<{ id: string }>(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status)
      VALUES ('skill','alice-skill-card','私人技能','alice','private','pending') RETURNING id`);
    const [invalid] = await queryStrict<{ id: string }>(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status)
      VALUES ('skill','alice-invalid-skill','未完成技能','alice','private','pending') RETURNING id`);
    await queryStrict(`INSERT INTO asset_content(asset_id,path,content) VALUES ($1,'SKILL.md',$2),($1,'references/extra.md','其他参考'),($3,'SKILL.md','invalid')`,
      [own!.id, "---\nid: alice-skill-card\nname: 私人技能\ndescription: 摘要\nwhenToUse: 开写时\n---\n" + body, invalid!.id]);
    await queryStrict(`INSERT INTO user_asset_subscription(user_id,asset_id,source,enabled)
      VALUES ('alice',$1,'user',true),('alice',$2,'user',true),('bob',$1,'user',true)`, [own!.id, invalid!.id]);
    invalidateAssetCache();
    const root = await mkdtemp(join(tmpdir(), "skoob-skill-cards-"));
    try {
      const config = { version: "0.1.0", name: "genre-directory", language: "zh", llm: { provider: "openai", service: "custom", configSource: "env", baseUrl: "https://example.invalid/v1", apiKey: "test-only", model: "test", temperature: 0.7, stream: false, apiFormat: "chat", thinkingBudget: 0 }, daemon: { schedule: { radarCron: "0 */6 * * *", writeCron: "*/15 * * * *" }, maxConcurrentBooks: 1, chaptersPerCycle: 1, retryDelayMs: 30000, cooldownAfterChapterMs: 0, maxChaptersPerDay: 50 }, modelOverrides: {}, notify: [] };
      const app = createStudioServer(config as never, root, { authRequired: true });
      const full = await app.request("/api/v1/skills", { headers: asUser("alice") });
      const short = await app.request("/api/v1/skills?summary=1", { headers: asUser("alice") });
      expect(full.status).toBe(200); expect(short.status).toBe(200);
      const fullData = await full.json(); const cards = await short.json();
      expect(cards.skills.map((skill: { id: string }) => skill.id)).toEqual(expect.arrayContaining(fullData.skills.map((skill: { id: string }) => skill.id)));
      expect(cards.diagnostics).toEqual([]);
      expect(cards.skills.find((skill: { id: string }) => skill.id === "alice-skill-card")).toMatchObject({ name: "私人技能", description: "摘要", whenToUse: "开写时" });
      expect(cards.skills.every((skill: { body?: string }) => skill.body === undefined)).toBe(true);
      expect(fullData.skills.find((skill: { id: string }) => skill.id === "alice-skill-card").body).toBe(body);
      const chosen = cards.skills.find((skill: { id: string }) => skill.id === "alice-skill-card");
      const detail = await app.request(`/api/v1/skills/${chosen.assetId}?version=${chosen.version}`, { headers: asUser("alice") });
      expect(detail.status).toBe(200); expect((await detail.json()).skill.body).toBe(body);
      const forbiddenDetail = await app.request(`/api/v1/skills/${chosen.assetId}`, { headers: asUser("bob") });
      expect(forbiddenDetail.status).toBe(404);
      await queryStrict("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('skill',$1,'同名数字','bob','private')", [chosen.assetId]);
      const numericCollision = await app.request(`/api/v1/skills/${chosen.assetId}`, { headers: asUser("bob") });
      expect(numericCollision.status).toBe(404);
      const stranger = await app.request("/api/v1/skills?summary=1", { headers: asUser("bob") });
      expect((await stranger.json()).skills.some((skill: { id: string }) => skill.id === "alice-skill-card")).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); invalidateAssetCache(); }
  });
  it("会员按稳定分组映射，不按订阅名称；未知分组、撤销和到期不授权", () => {
    expect(evaluateSubscriptions([subscription], groups).entitlements).toEqual(["hot_news.adapt"]);
    for (const patch of [{ groupId: 999 }, { status: "revoked" }, { expiresAt: "2000-01-01" }, { expiresAt: null }]) {
      expect(evaluateSubscriptions([{ ...subscription, ...patch }], groups).isMember).toBe(false);
    }
  });
  it("多订阅只合并适用权益，禁用分组立即撤权", () => {
    const both = [...groups, { groupId: 13, name: "季卡", enabled: true, entitlements: ["world.simulate" as const] }];
    expect(evaluateSubscriptions([subscription, { ...subscription, groupId: 13 }], both).entitlements)
      .toEqual(["hot_news.adapt", "world.simulate"]);
    expect(evaluateSubscriptions([subscription], [{ ...groups[0]!, enabled: false }]).isMember).toBe(false);
  });
  it("会员同步不清空资料和管理员角色", async () => {
    await syncUserFromSub2api({ id: "alice" }, { isMember: true, plan: "月卡", expiresAt: future });
    expect(await readUser("alice")).toMatchObject({ email: "admin@example.com", username: "alice", role: "admin" });
  });
  it("过时快照遇到上游故障不再授权，但不覆盖已知会员镜像", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    const access = await loadMembership("alice", "test-token", "https://relay.invalid", true);
    expect(access).toMatchObject({ isMember: false, stale: true, entitlements: [] });
    expect((await readUser("alice"))?.isMember).toBe(true);
  });
  it("新鲜快照复用；过时后同步撤销结果", async () => {
    const network = vi.fn(async () => new Response(JSON.stringify({ code: 0, data: [{ id: 1, group_id: 12, group: { name: "月卡" }, status: "active", expires_at: future }] })));
    vi.stubGlobal("fetch", network);
    expect((await loadMembership("bob", "token", "https://relay.invalid", true)).isMember).toBe(true);
    expect((await loadMembership("bob", "token", "https://relay.invalid")).isMember).toBe(true);
    expect(network).toHaveBeenCalledTimes(1);
    await queryStrict("UPDATE membership_snapshot SET synced_at=now()-interval '6 minutes' WHERE user_id='bob'", []);
    network.mockImplementation(async () => new Response(JSON.stringify({ code: 0, data: [] })));
    expect((await loadMembership("bob", "token", "https://relay.invalid")).isMember).toBe(false);
  });
  it("公开资源游客能看，使用要登录，普通登录用户不需要会员", async () => {
    const app = new Hono();
    app.get("/view", async (c) => await assetAccessGate(c, "genre", "public-genre") ?? c.json({ ok: true }));
    app.post("/use", async (c) => await assetAccessGate(c, "genre", "public-genre", true) ?? c.json({ ok: true }));
    expect((await app.request("/view")).status).toBe(200);
    expect((await app.request("/use", { method: "POST" })).status).toBe(401);
    expect((await app.request("/use", { method: "POST", headers: asUser("bob") })).status).toBe(200);
  });
  it("私有图谱、角色、模板不能跨用户读取；未知图谱拒绝访问", async () => {
    const app = new Hono();
    app.get("/book", async (c) => await graphAccessGate(c, "alice-book") ?? c.json({ ok: true }));
    app.get("/agent", async (c) => await agentAccessGate(c, "alice-agent") ?? c.json({ ok: true }));
    app.get("/template", async (c) => await assetAccessGate(c, "agent", "private-template") ?? c.json({ ok: true }));
    app.get("/unknown", async (c) => await graphAccessGate(c, "unknown") ?? c.json({ ok: true }));
    for (const path of ["/book", "/agent", "/template"]) {
      expect((await app.request(path)).status).toBe(404);
      expect((await app.request(path, { headers: asUser("bob") })).status).toBe(404);
      expect((await app.request(path, { headers: asUser("alice") })).status).toBe(200);
    }
    expect((await app.request("/unknown", { headers: asUser("alice") })).status).toBe(404);
  });
  it("真实角色与图谱路由不泄露其他用户记录", async () => {
    const graph = vi.fn(async () => ({ nodes: [{ id: "node", label: "private" }], edges: [] }));
    const app = createTianyanRoutes({ runsRoot: "/unused", getEngine: async () => ({ graphBuilder: { getGraphData: graph } } as never) });
    expect(await (await app.request("/api/v1/tianyan/agents")).json()).toEqual({ agents: [] });
    expect((await app.request("/api/v1/tianyan/agents?graphId=alice-book")).status).toBe(404);
    expect(await (await app.request("/api/v1/tianyan/agents", { headers: asUser("bob") })).json()).toEqual({ agents: [] });
    expect((await app.request("/api/v1/tianyan/graph/data/alice-book", { headers: asUser("bob") })).status).toBe(404);
    expect(graph).not.toHaveBeenCalled();
    expect((await app.request("/api/v1/tianyan/graph/data/alice-book", { headers: asUser("alice") })).status).toBe(200);
    expect(graph).toHaveBeenCalledOnce();
  });
  it("普通用户不能改他人画像或公共模板；管理员可以维护公共模板", async () => {
    const asset = (await queryStrict<{ id: string }>("SELECT id::text FROM asset WHERE slug='public-genre'", []))[0]!;
    const app = new Hono();
    app.put("/:kind/:id", async (c) => c.json({ allowed: await canEditResource(c, c.req.param("kind"), c.req.param("id")) }));
    expect(await (await app.request(`/asset/${asset.id}`, { method: "PUT", headers: asUser("bob") })).json()).toEqual({ allowed: false });
    expect(await (await app.request("/agent/alice-agent", { method: "PUT", headers: asUser("bob") })).json()).toEqual({ allowed: false });
    expect(await (await app.request(`/asset/${asset.id}`, { method: "PUT", headers: asUser("alice") })).json()).toEqual({ allowed: true });
  });
  it("公共智能体目录读取模板源，不将同名业务角色混入；使用时不回退到其他模板", async () => {
    await queryStrict("INSERT INTO asset(type,slug,title,visibility,review_status) VALUES ('agent','public-template','public','public','approved')", []);
    const templates = vi.fn(async () => [{ name: "public-template", zhName: "公开模板", content: "template" }, { name: "private-template", content: "private" }]);
    const roles = vi.fn(async () => [{ name: "public-template", persona: "private role" }]);
    const app = createTianwangLibraryRoutes({ projectRoot: process.cwd(), getEngine: async () => ({ graphBuilder: { loadAgentTemplate: templates, listAgentAssets: roles } } as never) });
    const result = await (await app.request("/api/v1/tianwang-library/templates?type=agent", { headers: { "X-Skoob-Relay": "1" } })).json();
    expect(result.assets.map((a: { id: string }) => a.id)).toEqual(["agent:public-template"]);
    expect(roles).not.toHaveBeenCalled();
    templates.mockResolvedValue([{ name: "private-template", zhName: "私有", content: "private" }]);
    expect((await app.request("/api/v1/tianwang-library/templates/agent:public-template/use", { headers: asUser("bob") })).status).toBe(404);
  });
  it("热点改编对游客返回登录要求，对非会员返回权益要求", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: 0, data: [] }))));
    const app = new Hono();
    app.post("/adapt", async (c) => await requireEntitlement(c, "hot_news.adapt") ?? c.json({ ok: true }));
    expect((await app.request("/adapt", { method: "POST" })).status).toBe(401);
    expect((await app.request("/adapt", { method: "POST", headers: asUser("bob") })).status).toBe(403);
  });
  it("私有资源的封面签名接口也拒绝跨用户访问", async () => {
    const app = new Hono();
    registerCoverRoutes(app, { generate: vi.fn() });
    const asset = (await queryStrict<{ id: string }>("SELECT id::text FROM asset WHERE slug='private-template'", []))[0]!;
    for (const path of ["book/alice-book", "agent/alice-agent", `asset/${asset.id}`]) {
      expect((await app.request(`/api/v1/covers/${path}`, { headers: asUser("bob") })).status).toBe(404);
      expect((await app.request(`/api/v1/covers/${path}`)).status).toBe(404);
    }
  });
  it("任意外站/协议相对 URL 不能回跳；允许本机配置的前端", () => {
    for (const url of ["https://example.invalid/steal", "//example.invalid", "javascript:alert(1)", "http://localhost:9002@evil.invalid"]) {
      expect(safeOAuthReturn(url, "http://localhost:4579/api/v1/account/oauth/start")).toBeNull();
    }
    expect(safeOAuthReturn("http://localhost:9002/create", "http://localhost:4579/start")).toBe("http://localhost:9002/create");
  });
  it("OAuth 缺失回跳地址时回账号页，分离开发用 9002，统一部署和桌面保持同源", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("SKOOB_SERVE_WEB", "");
    for (const host of ["localhost", "127.0.0.1"]) {
      expect(safeOAuthReturn("", `http://${host}:4579/api/v1/account/oauth/callback`)).toBe(`http://${host}:9002/settings/account`);
    }
    vi.stubEnv("SKOOB_SERVE_WEB", "1");
    expect(safeOAuthReturn("", "http://127.0.0.1:4590/callback")).toBe("http://127.0.0.1:4590/settings/account");
    vi.stubEnv("NODE_ENV", "production");
    expect(safeOAuthReturn("", "https://skoob.cc/api/v1/account/oauth/callback")).toBe("https://skoob.cc/settings/account");
  });
  it.each([
    { cookie: "", reason: "state_expired", path: "/settings/account" },
    { cookie: `skoob_oauth_return=${encodeURIComponent("http://127.0.0.1:9002/create?tianmo=genre#detail")}`, reason: "state_expired", path: "/create" },
    { cookie: `skoob_oauth_state=another-state; skoob_oauth_return=${encodeURIComponent("http://127.0.0.1:9002/create")}`, reason: "state_mismatch", path: "/create" },
  ])("OAuth 状态缺失或不匹配时安全回前端，不换令牌：$reason $path", async ({ cookie, reason, path }) => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("SKOOB_SERVE_WEB", "");
    const app = createUserRoutes({ projectRoot: process.cwd(), loadProjectConfig: vi.fn() });
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    const callback = await app.request("http://127.0.0.1:4579/api/v1/account/oauth/callback?code=unused-code&state=callback-state", { headers: { Cookie: cookie } });
    expect(callback.status).toBe(302);
    const redirect = new URL(callback.headers.get("location")!);
    expect(redirect.origin).toBe("http://127.0.0.1:9002");
    expect(redirect.pathname).toBe(path);
    expect(redirect.searchParams.get("oauth")).toBe("error");
    expect(redirect.searchParams.get("reason")).toBe(reason);
    expect(redirect.searchParams.has("handoff")).toBe(false);
    expect(callback.headers.get("cache-control")).toBe("no-store");
    expect(upstream).not.toHaveBeenCalled();
  });
  it("账号状态下发云端源地址（桌面授权登录的 start 目标，P0 密钥封堵）", async () => {
    const app = createUserRoutes({ projectRoot: process.cwd(), loadProjectConfig: async () => ({} as never) });
    vi.stubEnv("SKOOB_CLOUD_ORIGIN", "https://skoob.cc");
    const configured = await app.request("/api/v1/account/status");
    expect(configured.status).toBe(200);
    const status = await configured.json();
    expect(status.cloudOrigin).toBe("https://skoob.cc");
    // 匿名也要能拿到：登录墙场景正是前端需要它的时刻（桌面端 start 前先问这一跳）
    expect(status.loggedIn).toBe(false);
    // 未配置时回落官网默认值（本地实例由 prepareLocalRuntime 兜底，这里模拟裸启动）
    vi.stubEnv("SKOOB_CLOUD_ORIGIN", "");
    const fallback = await app.request("/api/v1/account/status");
    expect((await fallback.json()).cloudOrigin).toBe("https://skoob.cc");
  });
  it("OAuth 交接绑定浏览器，错误凭证不消耗交接码，正确凭证只能用一次", async () => {
    const verifier = "browser-secret";
    const challenge = createHash("sha256").update(verifier).digest("hex");
    const code = await issueOAuthHandoff({ token: "access-token", userId: "alice" }, challenge);
    expect(code).not.toContain("access-token");
    expect(await consumeHandoff(code, "another-browser")).toBeNull();
    expect(await consumeHandoff(code, verifier)).toEqual({ token: "access-token", userId: "alice" });
    expect(await consumeHandoff(code, verifier)).toBeNull();
  });
  it("交接载荷透传 refresh token 与有效期（受限令牌静默续期的依赖）", async () => {
    // 约定同上：issue 端传「已哈希」的 browser，consume 端收原文自己哈希。
    const verifier = "browser-secret-refresh";
    const challenge = createHash("sha256").update(verifier).digest("hex");
    const code = await issueOAuthHandoff(
      { token: "access-token-2", userId: "bob", refreshToken: "rt-from-relay", expiresIn: 3600 },
      challenge,
    );
    expect(await consumeHandoff(code, verifier)).toEqual({
      token: "access-token-2", userId: "bob", refreshToken: "rt-from-relay", expiresIn: 3600,
    });
  });
  it("静默续期转发官网 /auth/refresh；缺 refresh_token 直接拒绝", async () => {
    // resolveSub2apiUrl 先读环境变量（.env 里有生产值），测试里显式压住。
    vi.stubEnv("SKOOB_SUB2API_URL", "https://relay.invalid");
    const app = createUserRoutes({ projectRoot: process.cwd(), loadProjectConfig: async () => ({ account: { sub2apiUrl: "https://relay.invalid" } } as never) });
    const calls: Array<{ input: string; body: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      calls.push({ input: String(input), body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ code: 0, data: { access_token: "new-access", refresh_token: "rt-rotated", expires_in: 3600 } }), { headers: { "Content-Type": "application/json" } });
    }));
    const post = (body: unknown) => app.request("http://localhost:4579/api/v1/account/refresh", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await post({})).status).toBe(400);
    const ok = await post({ refresh_token: "rt-current" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ code: 0, data: { access_token: "new-access", refresh_token: "rt-rotated", expires_in: 3600 } });
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe("https://relay.invalid/api/v1/auth/refresh");
    expect(calls[0].body).toContain("rt-current");
  });
  it("权益配置接口要求管理员，不能通过公开账号接口前缀绕过", async () => {
    const app = createUserRoutes({ projectRoot: process.cwd(), loadProjectConfig: async () => ({} as never) });
    expect((await app.request("/api/v1/account/membership/groups")).status).toBe(403);
    expect((await app.request("/api/v1/account/membership/groups", { headers: asUser("bob") })).status).toBe(403);
    expect((await app.request("/api/v1/account/membership/groups", { headers: asUser("alice") })).status).toBe(200);
  });
  it("Free 套餐迁移入库、管理员可配置，不能通过配置授予付费权益", async () => {
    const app = createUserRoutes({ projectRoot: process.cwd(), loadProjectConfig: async () => ({} as never) });
    const initial = await (await app.request("/api/v1/account/membership/groups", { headers: asUser("alice") })).json();
    // Migration 074 explicitly grants Free users the public model catalog.
    expect(initial.freePlan).toMatchObject({ id: "free", enabled: true, entitlements: ["brainstorm.read", "hotboard.read", "templates.read", "models.use"] });
    const update = (user: string, body: unknown) => app.request("/api/v1/account/membership/free-plan", { method: "PUT", headers: { ...asUser(user), "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect((await update("bob", initial.freePlan)).status).toBe(403);
    expect((await update("alice", { ...initial.freePlan, entitlements: ["world.simulate"] })).status).toBe(400);
    expect((await update("alice", { ...initial.freePlan, entitlements: ["brainstorm.read"] })).status).toBe(200);
    const saved = await (await app.request("/api/v1/account/membership/groups", { headers: asUser("alice") })).json();
    expect(saved.freePlan.entitlements).toEqual(["brainstorm.read"]);
    expect(saved.groups).toEqual(initial.groups);
    expect((await update("alice", initial.freePlan)).status).toBe(200);
  });
  it.each([new TypeError("fetch failed"), new DOMException("timed out", "TimeoutError")])("OAuth 换令牌网络失败时回到前端，不泄漏原始异常：%s", async (error) => {
    const app = createUserRoutes({ projectRoot: process.cwd(), loadProjectConfig: async () => ({ account: { sub2apiUrl: "https://relay.invalid" } } as never) });
    const start = await app.request(`http://localhost:4579/api/v1/account/oauth/start?returnTo=${encodeURIComponent("http://localhost:9002/create?tianmo=genre#detail")}&challenge=${"a".repeat(64)}`);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const cookie = start.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    const upstream = vi.fn().mockRejectedValue(error);
    vi.stubGlobal("fetch", upstream);
    const callback = await app.request(`http://localhost:4579/api/v1/account/oauth/callback?code=relay-code&state=${state}`, { headers: { Cookie: cookie } });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("http://localhost:9002/create?tianmo=genre&oauth=error&reason=upstream_unavailable#detail");
    expect(callback.headers.get("cache-control")).toBe("no-store");
    expect(callback.headers.get("referrer-policy")).toBe("no-referrer");
    expect(upstream.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
  it("OAuth 完整回跳只携带一次性凭证，兑换需要受信来源和原浏览器凭证", async () => {
    const verifier = "browser-verifier";
    const challenge = createHash("sha256").update(verifier).digest("hex");
    const app = createUserRoutes({ projectRoot: process.cwd(), loadProjectConfig: async () => ({ account: { sub2apiUrl: "https://relay.invalid" } } as never) });
    const start = await app.request(`http://localhost:4579/api/v1/account/oauth/start?returnTo=${encodeURIComponent("http://localhost:9002/create")}&challenge=${challenge}`);
    expect(start.status).toBe(302);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const cookie = start.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: 0, data: { access_token: "secret-from-relay", user: { id: "alice" } } }))));
    const callback = await app.request(`http://localhost:4579/api/v1/account/oauth/callback?code=relay-code&state=${state}`, { headers: { Cookie: cookie } });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).not.toContain("secret-from-relay");
    const redirect = new URL(callback.headers.get("location")!);
    expect(redirect.origin).toBe("http://localhost:9002");
    const code = redirect.searchParams.get("handoff");
    expect(code).toBeTruthy();
    const exchange = (origin: string, browser: string) => app.request("http://localhost:4579/api/v1/account/oauth/exchange", {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ code, verifier: browser }),
    });
    vi.stubEnv("VITEST", "");
    installSub2apiResolver(async () => "https://relay.invalid");
    const upstream = vi.fn(async () => new Response("", { status: 401 }));
    vi.stubGlobal("fetch", upstream);
    const identity = new Hono();
    identity.get("/", async c => c.json({ loggedIn: (await identityOf(c)).loggedIn }));
    const session = (userId: string) => identity.request("/", { headers: { Authorization: "Bearer secret-from-relay", "X-Skoob-User": userId } });
    expect((await exchange("https://evil.invalid", verifier)).status).toBe(403);
    expect((await exchange("http://localhost:9002", "wrong-browser")).status).toBe(401);
    expect(await (await session("alice")).json()).toEqual({ loggedIn: false });
    upstream.mockClear();
    const success = await exchange("http://localhost:9002", verifier);
    expect(await success.json()).toEqual({ token: "secret-from-relay", userId: "alice" });
    expect(success.headers.get("cache-control")).toBe("no-store");
    expect(await (await session("alice")).json()).toEqual({ loggedIn: true });
    expect(await (await session("bob")).json()).toEqual({ loggedIn: false });
    expect(upstream).not.toHaveBeenCalled();
    expect((await exchange("http://localhost:9002", verifier)).status).toBe(401);
  });
  it("运行服务不会因调试信任头开关或缺失中转站地址接受假身份", async () => {
    vi.stubEnv("VITEST", ""); vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("SKOOB_AUTH_TRUST_HEADER", "1");
    installSub2apiResolver(async () => "");
    const app = new Hono();
    app.get("/", async (c) => c.json({ loggedIn: (await identityOf(c)).loggedIn }));
    expect(await (await app.request("/", { headers: asUser("alice") })).json()).toEqual({ loggedIn: false });
  });
});
