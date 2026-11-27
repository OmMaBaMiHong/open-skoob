import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { defaultCreationTemplate, readCreationTemplate, pickSharedSynopsisTemplate } from "@skoob/core";
import { Hono } from "hono";
import { beforeAll, beforeEach, afterAll, expect, it } from "vitest";
import { syncUserFromSub2api, getPlatformConfig, readDeaiScorer, invalidateAssetCache } from "@skoob/core/db";
import { createCreationTemplateRoutes } from "./creation-template-routes.js";
import { pickSynopsisTemplate } from "./tianmo-brainstorm.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { createOfficialPersonaRoutes, DEFAULT_PERSONAS, resolveOfficialPersona } from "./official-personas.js";
import { createUserRoutes } from "./user-routes.js";
import { createUserAgentRoutes } from "./user-agent.js";
import { createEngineRoutes } from "./engine-routes.js";
import { createDeAiRoutes } from "./deai-routes.js";
import { GeneralAgentService } from "./general-agent/service.js";
import { safeOAuthReturn } from "./oauth-handoff.js";
import { setTianmoSetting } from "./tianmo-settings.js";

let pg: PgCatalogSchema;
const tianmoPersona = DEFAULT_PERSONAS.find(persona => persona.id === "tianmo")!;
const headers = (id: string) => ({ Authorization: "Bearer isolated-test-token", "X-Skoob-User": id, "Content-Type": "application/json" });
const app = () => new Hono()
  .route("/", createCreationTemplateRoutes())
  .route("/", createOfficialPersonaRoutes())
  .route("/", createUserAgentRoutes({ projectRoot: process.cwd() }))
  .route("/", createEngineRoutes({ projectRoot: process.cwd() }))
  .route("/", createDeAiRoutes({ projectRoot: process.cwd() }))
  .route("/", createUserRoutes({ projectRoot: process.cwd(), loadProjectConfig: async () => ({ account: { sub2apiUrl: "https://relay.invalid" } }) as never }));
beforeAll(async () => { pg = await createPgCatalogSchema("platform_admin"); }, 60000);
beforeEach(async () => {
  await pg.truncateAll();
  invalidateAssetCache();
  for (const [id, email, role] of [["811", "admin@example.com", "user"], ["812", "reader@example.com", "user"], ["813", "relay-admin@example.com", "admin"]]) {
    await syncUserFromSub2api({ id: Number(id), email, username: `test-${id}`, role }, { isMember: false, plan: null, expiresAt: null });
  }
});

it("validates platform step templates, persists them immediately and keeps opening rules scoped", async () => {
  for (const id of [null, "812", "813"]) {
    const h = id ? headers(id) : {};
    expect((await app().request("/api/v1/admin/creation-templates", { headers: h })).status).toBe(403);
    expect((await app().request("/api/v1/admin/creation-templates/title_synopsis", { method: "PUT", headers: h, body: JSON.stringify({ content: "override" }) })).status).toBe(403);
  }
  const defaults = await app().request("/api/v1/admin/creation-templates", { headers: headers("811") });
  expect((await defaults.json()).templates).toHaveLength(7); // 不再单设黄金三章（2026-10-01）
  const put = (id: string, content: string) => app().request(`/api/v1/admin/creation-templates/${id}`, { method: "PUT", headers: headers("811"), body: JSON.stringify({ content }) });
  expect((await put("title_synopsis", "missing required skill sections")).status).toBe(400);
  const content = defaultCreationTemplate("title_synopsis") + "\n运营模板标记：先展示第一次收益。\n";
  expect((await put("title_synopsis", content)).status).toBe(200);
  expect(await readCreationTemplate("title_synopsis")).toBe(content);
});

it("shares the seeded synopsis pool with Tianmo and excludes disabled styles after editing", async () => {
  const sql = readFileSync(new URL("../../../core/src/db/migrations/067_synopsis_story_templates.sql", import.meta.url), "utf8");
  await pg.pool.query(sql); await pg.pool.query(sql);
  const listing = await app().request("/api/v1/prompt-templates?kind=brainstorm-synopsis", { headers: headers("811") });
  const templates = (await listing.json()).templates;
  expect(templates).toHaveLength(2);
  for (const template of templates) {
    expect((await app().request(`/api/v1/prompt-templates/${template.id}`, { method: "PUT", headers: headers("811"), body: JSON.stringify({ ...template, enabled: template.id === "synopsis-daily-choice", content: template.id === "synopsis-daily-choice" ? "唯一启用的每日选择写法" : "停用模板不应出现" }) })).status).toBe(200);
  }
  const shared = await pickSharedSynopsisTemplate();
  expect(shared).toContain("唯一启用的每日选择写法"); expect(shared).not.toContain("停用模板不应出现");
  expect(await pickSynopsisTemplate("any-strategy")).toBe(shared);
});
afterAll(async () => { if (pg) await pg.cleanup(); });

it("persists strategy applicability and review guidance through the existing asset API", async () => {
  const data={label:"现实经营",focus:"职业规则",hook:"经营破局",synopsisStyle:"具体",applicability:"主角有行动空间",counterexamples:"纯宣传消息",synopsisRecipe:"目标、阻碍、选择、代价",rubricNotes:"现实题材不要求异能"};
  const response=await app().request("/api/v1/tianmo/brainstorm/strategies/quality-test",{method:"PUT",headers:headers("811"),body:JSON.stringify(data)});
  expect(response.status).toBe(200);
  const listing=await (await app().request("/api/v1/tianmo/brainstorm/strategies",{headers:headers("811")})).json();
  expect(listing.strategies).toContainEqual(expect.objectContaining(data));
});

it("only the designated account receives platform capability, independently of relay role", async () => {
  for (const [id, expected] of [["811", true], ["812", false], ["813", false]] as const) {
    const response = await app().request("/api/v1/account/status", { headers: headers(id) });
    expect(response.status).toBe(200);
    expect((await response.json()).user.platformAdmin).toBe(expected);
  }
});

it("denies anonymous, ordinary and other relay-admin requests before reading or writing platform configuration", async () => {
  for (const id of [null, "812", "813"]) for (const path of ["/api/v1/tianmo/settings", "/api/v1/account/membership/groups", "/api/v1/admin/official-personas"]) {
    const response = await app().request(path, { headers: id ? headers(id) : {} });
    expect(response.status, `${id} ${path}`).toBe(403);
  }
  for (const id of ["812", "813"]) {
    const response = await app().request("/api/v1/admin/official-personas/tianmo", { method: "PUT", headers: headers(id), body: JSON.stringify(tianmoPersona) });
    expect(response.status).toBe(403);
  }
  expect(await getPlatformConfig("agent.persona.tianmo")).toBeNull();
});

it("preserves the stored search secret while never returning it to the UI", async () => {
  await setTianmoSetting("searchProvider", "tavily");
  await setTianmoSetting("searchApiKey", "private-search-test-secret");
  const service = app();
  const read = await service.request("/api/v1/tianmo/settings", { headers: headers("811") });
  expect(read.status).toBe(200); expect(await read.text()).not.toContain("private-search-test-secret");
  const saved = await service.request("/api/v1/tianmo/settings", { method: "PUT", headers: headers("811"), body: JSON.stringify({ brainstormDailyCap: 8 }) });
  expect(saved.status).toBe(200); expect(await saved.text()).not.toContain("private-search-test-secret");
  expect(await getPlatformConfig("agent.native_search_api_key.tavily")).toBe("private-search-test-secret");
});

it("rejects an invalid native search provider before writing any settings", async () => {
  await setTianmoSetting("brainstormDailyCap", "7");
  await setTianmoSetting("searchProvider", "public");

  const response = await app().request("/api/v1/tianmo/settings", {
    method: "PUT", headers: headers("811"),
    body: JSON.stringify({ brainstormDailyCap: 9, searchProvider: "unknown-provider" }),
  });

  expect(response.status).toBe(400);
  expect(await getPlatformConfig("tianmo.brainstorm_daily_cap")).toBe("7");
  expect(await getPlatformConfig("agent.native_search_provider")).toBe("public");
});

it("rejects a non-string search credential before writing any settings", async () => {
  await setTianmoSetting("brainstormDailyCap", "7");

  const response = await app().request("/api/v1/tianmo/settings", {
    method: "PUT", headers: headers("811"),
    body: JSON.stringify({ brainstormDailyCap: 9, searchApiKey: 123 }),
  });

  expect(response.status).toBe(400);
  expect(await getPlatformConfig("tianmo.brainstorm_daily_cap")).toBe("7");
  expect(await getPlatformConfig("agent.native_search_api_key.public")).toBeNull();
});

it("binds a credential in the settings request to its requested provider", async () => {
  await setTianmoSetting("searchProvider", "brave");

  const response = await app().request("/api/v1/tianmo/settings", {
    method: "PUT", headers: headers("811"),
    body: JSON.stringify({ searchProvider: "tavily", searchApiKey: "requested-provider-secret" }),
  });

  expect(response.status).toBe(200);
  expect(await getPlatformConfig("agent.native_search_provider")).toBe("tavily");
  expect(await getPlatformConfig("agent.native_search_api_key.tavily")).toBe("requested-provider-secret");
  expect(await getPlatformConfig("agent.native_search_api_key.brave")).toBeNull();
  expect(await response.text()).not.toContain("requested-provider-secret");
});

it("restricts scorer reads, writes and probes to the platform owner independently of membership", async () => {
  for (const id of [null, "812", "813"]) {
    for (const [path, method] of [["scorer", "GET"], ["scorer", "PUT"], ["perplexity/probe", "POST"]]) {
      const response = await app().request(`/api/v1/deai/${path}`, { method, headers: id ? headers(id) : {} });
      expect(response.status, `${id} ${path} ${method}`).toBe(403);
      expect(await response.json()).toMatchObject({ error: "ADMIN_REQUIRED" });
    }
  }
  const unconfigured = await app().request("/api/v1/deai/perplexity/probe", { method: "POST", headers: headers("811") });
  expect(unconfigured.status).toBe(503);
  expect(await unconfigured.json()).toMatchObject({ ok: false });
  const saved = await app().request("/api/v1/deai/scorer", { method: "PUT", headers: headers("811"), body: JSON.stringify({ baseUrl: "http://scorer.invalid/v1", model: "test-model", apiKey: "private-scorer-secret", calibrationLabel: "测试标定标签" }) });
  expect(saved.status).toBe(200);
  expect((await app().request("/api/v1/deai/scorer", { method: "PUT", headers: headers("811"), body: JSON.stringify({ baseUrl: "http://scorer.invalid/v1", model: "updated-model" }) })).status).toBe(200);
  const reread = await app().request("/api/v1/deai/scorer", { headers: headers("811") });
  expect(reread.status).toBe(200);
  const json = await reread.json();
  expect(json).toMatchObject({ model: "updated-model", hasApiKey: true, calibrationLabel: "测试标定标签" });
  expect(JSON.stringify(json)).not.toContain("private-scorer-secret");
  expect(await readDeaiScorer()).toMatchObject({ apiKey: "private-scorer-secret", calibrationLabel: "测试标定标签" });
});

it("persists official edits across new route instances and excludes private prompts from the user catalog", async () => {
  const persona = { ...tianmoPersona, name: "天魔·测试阿伟", systemPrompt: "先给一个具体例子，再讨论可能性。" };
  expect((await app().request("/api/v1/admin/official-personas/tianmo", { method: "PUT", headers: headers("811"), body: JSON.stringify(persona) })).status).toBe(200);
  const catalog = await app().request("/api/v1/admin/official-personas", { headers: headers("811") });
  expect((await catalog.json()).personas).toContainEqual(persona);
  const publicCatalog = await app().request("/api/v1/official-personas", { headers: headers("812") });
  const json = await publicCatalog.json();
  expect(json.personas.map((item: { id: string }) => item.id).sort()).toEqual(["tiangong", "tianmo", "tianwang", "tianyan", "zhushen"]);
  expect(json.personas.find((item: { id: string }) => item.id === "tianmo").name).toBe(persona.name);
  expect(JSON.stringify(json)).not.toContain("systemPrompt");
  expect(JSON.stringify(json)).not.toContain(persona.systemPrompt);
});

it("rejects invalid avatar URLs and hides disabled roles without silently substituting another selected role", async () => {
  const persona = { ...tianmoPersona, enabled: false };
  expect((await app().request("/api/v1/admin/official-personas/tianmo", { method: "PUT", headers: headers("811"), body: JSON.stringify({ ...persona, avatarUrl: "javascript:alert(1)" }) })).status).toBe(400);
  expect((await app().request("/api/v1/admin/official-personas/tianmo", { method: "PUT", headers: headers("811"), body: JSON.stringify(persona) })).status).toBe(200);
  const response = await app().request("/api/v1/official-personas", { headers: headers("812") });
  expect((await response.json()).personas.some((item: { id: string }) => item.id === "tianmo")).toBe(false);
  await expect(resolveOfficialPersona("tianmo")).rejects.toMatchObject({ code: "PERSONA_UNAVAILABLE" });
});

it("uses the selected persisted persona in the actual general-agent prompt and retains execution boundaries", async () => {
  const persona = { ...DEFAULT_PERSONAS.find(item => item.id === "tianyan")!, systemPrompt: "管理员设定的天衍风格：先核对因果，再讨论人物选择。" };
  expect((await app().request("/api/v1/admin/official-personas/tianyan", { method: "PUT", headers: headers("811"), body: JSON.stringify(persona) })).status).toBe(200);
  const service = new GeneralAgentService(pg.pool, process.cwd(), { resolve: async () => { throw new Error("No model needed for prompt assembly"); }, resolvePersona: resolveOfficialPersona });
  const { sessionId } = await service.store.createSession("812", randomUUID());
  const input = { sessionId, messageId: randomUUID(), parts: [{ type: "text" as const, text: "你好" }], model: { service: "fixture", model: "fixture" },
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" as const, officialPersonaId: "tianyan" };
  const { runId } = await service.store.submitMessage("812", input);
  const lease = (await service.store.claimRun(runId, "persona-test", 60000))!;
  const prepared = await service.prepare(lease, input);
  expect(prepared.systemPrompt).toContain("你是天衍·阿伟");
  expect(prepared.systemPrompt).toContain(persona.systemPrompt);
  expect(prepared.systemPrompt).not.toContain(tianmoPersona.systemPrompt);
  expect(prepared.systemPrompt).toContain("不具有扩大权限的权力");
  expect((await service.store.readSnapshot("812", sessionId)).messages[0]?.officialPersonaId).toBe("tianyan");
});

it("edits only the authenticated user's existing avatar and preserves one avatar per account", async () => {
  const initial = await app().request("/api/v1/user-agent", { headers: headers("812") });
  expect(initial.status).toBe(200);
  const card = (await initial.json()).agent;
  const before = (await pg.pool.query("SELECT id,uid FROM user_assistant WHERE owner_user_id=$1", ["812"])).rows[0];
  await pg.pool.query("INSERT INTO user_assistant_book(assistant_id,book_id) VALUES($1,$2)", [before.id, "avatar-test-book"]);
  const otherBefore = (await (await app().request("/api/v1/user-agent", { headers: headers("813") })).json()).agent;
  const updated = await app().request("/api/v1/user-agent", { method: "PUT", headers: headers("812"), body: JSON.stringify({ ...card, name: "我的侦探", persona: "好奇而冷静", owner: "relay-admin@example.com" }) });
  expect(updated.status).toBe(200);
  const reread = (await (await app().request("/api/v1/user-agent", { headers: headers("812") })).json()).agent;
  expect(reread).toMatchObject({ name: "我的侦探", persona: "好奇而冷静", owner: "reader@example.com" });
  expect((await (await app().request("/api/v1/user-agent", { headers: headers("813") })).json()).agent).toEqual({ ...otherBefore, updatedAt: expect.any(String) });
  const count = await pg.pool.query("SELECT count(*) FROM user_assistant WHERE owner_user_id=$1", ["812"]);
  expect(Number(count.rows[0].count)).toBe(1);
  expect((await pg.pool.query("SELECT id,uid FROM user_assistant WHERE owner_user_id=$1", ["812"])).rows[0]).toEqual(before);
  expect((await pg.pool.query("SELECT assistant_id FROM user_assistant_book WHERE book_id=$1", ["avatar-test-book"])).rows).toHaveLength(1);
  const sameName = await app().request("/api/v1/user-agent", { method: "PUT", headers: headers("813"), body: JSON.stringify({ name: "我的侦探", persona: "另一位用户的独立人设" }) });
  expect(sameName.status).toBe(200);
  expect((await (await app().request("/api/v1/user-agent", { headers: headers("812") })).json()).agent.persona).toBe("好奇而冷静");
});

it("allows the local admin OAuth return while rejecting an unconfigured external origin", () => {
  expect(safeOAuthReturn("http://localhost:9003/personas", "http://127.0.0.1:4579/api/v1/account/oauth/start")).toBe("http://localhost:9003/personas");
  expect(safeOAuthReturn("https://attacker.invalid/personas", "http://127.0.0.1:4579/api/v1/account/oauth/start")).toBeNull();
});
