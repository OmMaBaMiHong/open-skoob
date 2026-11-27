import { Hono } from "hono";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { registerPersonaDirectory, loadPersonaContext } from "./persona-directory.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
vi.mock("./auth-context.js", () => ({ identityOf: async (c: any) => ({ userId: c.req.header("x-test-user") ?? null }) }));
let pg: PgCatalogSchema;
const app = new Hono(); registerPersonaDirectory(app);
beforeAll(async () => {
  pg = await createPgCatalogSchema("persona_directory");
  await pg.pool.query(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status,graph_id)
    VALUES('agent','public-persona','狗头军师','platform','public','approved','template-resource:public'),
      ('agent','mine-persona','本人角色','owner','private','pending','legacy'),
      ('agent','foreign-persona','其他用户角色','other','private','pending','legacy')`);
  await pg.pool.query(`UPDATE agent_catalog SET status='ready',evolution_stage=2,skill_asset_ids='["42"]' WHERE slug='public-persona'`);
  await pg.pool.query(`UPDATE agent_catalog SET status='ready',evolution_stage=1 WHERE slug IN ('mine-persona','foreign-persona')`);
  await pg.pool.query(`INSERT INTO asset_content(asset_id,path,content) SELECT id,'ARCHETYPE.md','已有画像正文' FROM asset WHERE type='agent'`);
  await pg.pool.query(`INSERT INTO user_assistant(owner_user_id,uid,name,persona,bio,behavior)
    VALUES('owner','user-owner','我的智能体','耐心','创作助手','先核对事实'),('other','user-other','别人本人','沉静','私人助手','谨慎')`);
}, 60_000);
afterAll(async () => { await pg?.cleanup(); });
it("lists public and owned identities without subscriptions, omits private peers and bodies", async () => {
  const response = await app.request("/api/v1/personas", { headers: { "x-test-user": "owner" } });
  expect(response.status).toBe(200);
  const { personas } = await response.json();
  expect(personas.map((item: any) => item.name)).toEqual(["我的智能体", "狗头军师", "本人角色"]);
  expect(personas[0]).toMatchObject({ ref: { kind: "user-agent", id: "user-owner" }, evolution: { stage: 1 } });
  expect(personas[1]).toMatchObject({ kind: "role", evolution: { stage: 2 }, skillAssetIds: ["42"], ref: { kind: "template-resource" } });
  expect(JSON.stringify(personas)).not.toContain('"content"');
  expect(response.headers.get("Server-Timing")).toMatch(/directory;dur=/);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
});
it("loads only the chosen original asset body and enforces visibility without consulting subscriptions", async () => {
  const rows = (await pg.pool.query("SELECT id::text,slug FROM asset WHERE type='agent'")).rows;
  const publicId = rows.find(row => row.slug === "public-persona").id;
  expect(await loadPersonaContext("owner", publicId)).toMatchObject({ assetId: publicId, name: "狗头军师", files: [{ path: "ARCHETYPE.md", content: "已有画像正文" }] });
  await expect(loadPersonaContext("owner", rows.find(row => row.slug === "foreign-persona").id)).rejects.toMatchObject({ code: "CAPABILITY_FORBIDDEN" });
  await expect(loadPersonaContext("owner", "bad-id")).rejects.toMatchObject({ code: "CAPABILITY_FORBIDDEN" });
});
it("keeps the personal identity out of anonymous and other accounts' directories", async () => {
  const anonymous = await (await app.request("/api/v1/personas")).json();
  expect(anonymous.personas.map((item: any) => item.name)).toEqual(["狗头军师"]);
  const other = await (await app.request("/api/v1/personas", { headers: { "x-test-user": "other" } })).json();
  expect(other.personas.map((item: any) => item.name)).toEqual(["别人本人", "狗头军师", "其他用户角色"]);
});
