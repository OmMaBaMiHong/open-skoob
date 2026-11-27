import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { Hono } from "hono";
import ts from "typescript";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agentProfileExtra } from "@skoob/core";
import { canWriteBook, GeneralAgentError, SkillLoader, getAgent, queryStrict, requirePool, upsertAgent } from "@skoob/core/db";
import { SkillAssetIdsSchema } from "@skoob/engine-contracts";
import { identityOf } from "./auth-context.js";
import { invalidateCatalogResponseCache } from "./catalog-response-cache.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";

const source = ts.createSourceFile("server.ts", await readFile(new URL("./server.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
function find(node: ts.Node, match: (node: ts.Node) => boolean): ts.Node | undefined {
  return match(node) ? node : ts.forEachChild(node, child => find(child, match));
}
const metadata = find(source, node => ts.isVariableDeclaration(node) && node.name.getText(source) === "agentAssetMetadata");
const route = find(source, node => ts.isCallExpression(node) && node.expression.getText(source) === "app.put"
  && ts.isStringLiteral(node.arguments[0]!) && node.arguments[0].text === "/api/v1/character-cards/:id");
const detail = find(source, node => ts.isCallExpression(node) && node.expression.getText(source) === "app.get"
  && ts.isStringLiteral(node.arguments[0]!) && node.arguments[0].text === "/api/v1/agent-prototypes/:slug");
if (!metadata || !route || !detail) throw new Error("Persona routes or the metadata helper were not found");
// Run the actual registration and metadata helper with real storage, without starting server workers.
const app = new Hono();
runInNewContext(ts.transpileModule(`const ${metadata.getText(source)};\n${route.getText(source)};\n${detail.getText(source)};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText, { app, agentProfileExtra, canWriteBook, GeneralAgentError, SkillLoader, getAgent,
  queryStrict, requirePool, upsertAgent, SkillAssetIdsSchema, identityOf, invalidateCatalogResponseCache });

let pg: PgCatalogSchema;
beforeAll(async () => {
  pg = await createPgCatalogSchema("persona_skill_routes");
  expect((await pg.pool.query("SELECT current_schema() AS schema")).rows[0].schema).toBe(pg.schema);
}, 60_000);
afterAll(async () => { await pg?.cleanup(); });

const protectedProfile = { memoryDigest: { privateRun: "private-memory" }, realm: { current: "筑基" }, branch: { parent: "private-origin" } };
async function skill(owner = "alice", visibility = "private", content = "读取材料后分析人物目标，再说明判断依据。") {
  const id = (await pg.pool.query(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status)
    VALUES('skill',$1,'人物分析方法',$2,$3,'approved') RETURNING id::text`, [`method-${randomUUID()}`, owner, visibility])).rows[0].id;
  if (content) await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'SKILL.md',$2)", [id, content]);
  return id as string;
}
async function persona(skillAssetIds: string[], owner: string | null = "alice", origin = "user") {
  const uid = `a_${randomUUID()}`;
  await pg.pool.query(`INSERT INTO agent(uid,name,origin,owner_user_id,persona,profile_extra)
    VALUES($1,$1,$2,$3,'已有的人设',$4)`, [uid, origin, owner, { ...protectedProfile, skillAssetIds, voice: "沉静" }]);
  return uid;
}
async function stored(uid: string) {
  return (await pg.pool.query("SELECT to_jsonb(a) AS data FROM agent a WHERE uid=$1", [uid])).rows[0].data;
}
function put(uid: string, body: Record<string, unknown>, user: string | null = "alice") {
  return app.request(`/api/v1/character-cards/${uid}`, { method: "PUT", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...(user ? { Authorization: "Bearer persona-route-test", "X-Skoob-User": user } : {}) } });
}

it("binds creator-owned skill IDs and unbinds with an explicit empty array without replacing private memory", async () => {
  const first = await skill(), next = await skill();
  const uid = await persona([first]);
  const bound = await put(uid, { skillAssetIds: [next, next], persona: "更新的人设",
    profileExtra: { ...protectedProfile, memoryDigest: {}, realm: {}, branch: {}, voice: "明快" } });
  expect(bound.status).toBe(200);
  expect((await bound.json()).card.profileExtra).toMatchObject({ ...protectedProfile, voice: "明快", skillAssetIds: [next] });
  const unbound = await put(uid, { skillAssetIds: [] });
  expect(unbound.status).toBe(200);
  expect((await unbound.json()).card.profileExtra).toMatchObject({ ...protectedProfile, voice: "明快", skillAssetIds: [] });
  expect((await stored(uid)).persona).toBe("更新的人设");
});

it.each([{ ids: ["0"] }, { ids: ["01"] }, { ids: ["9223372036854775808"] }, { ids: [123] }, { ids: "1" }, { ids: null }])("rejects invalid binding $ids before changing the card", async ({ ids }) => {
  const original = await skill(), uid = await persona([original]), before = await stored(uid);
  const response = await put(uid, { skillAssetIds: ids, persona: "不得保存", profileExtra: { voice: "不得保存", memoryDigest: {} } });
  expect(response.status).toBe(400); expect((await response.json()).error).toBe("INVALID_SKILL_IDS");
  expect(await stored(uid)).toEqual(before);
});

it.each([null, "bob"])("rejects a binding from %s without changing original skills or private memory", async user => {
  const original = await skill(), uid = await persona([original]), before = await stored(uid);
  const response = await put(uid, { skillAssetIds: [], persona: "不得保存", profileExtra: { memoryDigest: {}, realm: {}, branch: {} } }, user);
  expect(response.status).toBe(user ? 403 : 401);
  expect((await response.json()).error).toBe(user ? "NOT_YOUR_AGENT" : "LOGIN_REQUIRED");
  expect(await stored(uid)).toEqual(before);
});

it.each(["private", "unsubscribed", "disabled", "missing", "invalid-package"])("rejects an unavailable %s skill without partially saving card fields", async kind => {
  const original = await skill(), uid = await persona([original]), before = await stored(uid);
  let selected = original;
  if (kind === "private") selected = await skill("bob");
  if (kind === "unsubscribed") selected = await skill("bob", "public");
  if (kind === "disabled") await pg.pool.query("INSERT INTO user_asset_subscription(user_id,asset_id,enabled) VALUES('alice',$1,false)", [original]);
  if (kind === "missing") selected = "9223372036854775807";
  if (kind === "invalid-package") selected = await skill("alice", "private", "");
  const response = await put(uid, { persona: "不得保存", profileExtra: { skillAssetIds: [selected], voice: "不得保存", memoryDigest: {} } });
  expect(response.status).toBe(kind === "disabled" ? 409 : kind === "invalid-package" ? 400 : 404);
  expect((await response.json()).error).toBe(kind === "disabled" ? "SKILL_DISABLED" : kind === "invalid-package" ? "INVALID_SKILL_PACKAGE" : "SKILL_NOT_FOUND");
  expect(await stored(uid)).toEqual(before);
});

it("updates ordinary profile fields without replacing protected memory or omitting the existing skill binding", async () => {
  const original = await skill(), uid = await persona([original]);
  const response = await put(uid, { persona: "新的普通人设", memoryDigest: { forged: true }, realm: {}, branch: {},
    profileExtra: { voice: "温和", memoryDigest: { forged: true }, realm: {}, branch: {} } });
  expect(response.status).toBe(200);
  expect((await response.json()).card.profileExtra).toMatchObject({ ...protectedProfile, skillAssetIds: [original], voice: "温和" });
  expect((await stored(uid)).persona).toBe("新的普通人设");
});

it("refuses unowned and foreign-book personas before modifying their skill bindings", async () => {
  const original = await skill();
  const bookId = `foreign-${randomUUID()}`;
  await pg.pool.query("INSERT INTO book(slug,title,config,owner_user_id) VALUES($1,'别人的作品','{}','bob')", [bookId]);
  for (const uid of [await persona([original], null, "tianmo"), await persona([original], null, `book:${bookId}`)]) {
    const before = await stored(uid);
    const response = await put(uid, { skillAssetIds: [], persona: "不得保存" });
    expect(response.status).toBe(403); expect((await response.json()).error).toBe("NOT_YOUR_AGENT");
    expect(await stored(uid)).toEqual(before);
  }
});

it.each(["agent", "setting"])("reads the current %s template body before its legacy file", async type => {
  const slug = `prototype-${randomUUID()}`;
  const id = (await pg.pool.query(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status)
    VALUES($1,$2,'现行模板','alice','public','approved') RETURNING id::text`, [type, slug])).rows[0].id;
  await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'template.md','现行完整模板正文'),($1,$2,'旧模板正文')",
    [id, type === "setting" ? "SETTING.md" : "ARCHETYPE.md"]);
  const response = await app.request(`/api/v1/agent-prototypes/${slug}`);
  expect(response.status).toBe(200);
  expect((await response.json()).prototype).toEqual({ id: slug, name: "现行模板", content: "现行完整模板正文" });
});

it("keeps the existing ARCHETYPE.md prototype detail readable", async () => {
  const slug = `legacy-${randomUUID()}`;
  const id = (await pg.pool.query(`INSERT INTO asset(type,slug,title,visibility,review_status)
    VALUES('agent',$1,'已有原型','public','approved') RETURNING id::text`, [slug])).rows[0].id;
  await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'ARCHETYPE.md','原有原型全文')", [id]);
  const response = await app.request(`/api/v1/agent-prototypes/${slug}`);
  expect(response.status).toBe(200);
  expect((await response.json()).prototype).toEqual({ id: slug, name: "已有原型", content: "原有原型全文" });
});
