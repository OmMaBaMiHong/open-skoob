import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Hono } from "hono";
import * as db from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { registerTemplateCardRoutes } from "./template-card-routes.js";
vi.mock("./auth-context.js", () => ({ identityOf: async (c: any) => ({ userId: c.req.header("x-test-user") ?? null }) }));
let pg: PgCatalogSchema;
const app = new Hono(); registerTemplateCardRoutes(app);
beforeAll(async () => { pg = await createPgCatalogSchema("template_cards"); }, 60000);
afterAll(async () => { await pg?.cleanup(); });
const genres = async (user?: string) => (await (await app.request("/api/v1/genres/cards", { headers: user ? { "x-test-user": user } : {} })).json() as any).genres;
async function asset(type: string, slug: string, user = "42", visibility = "public") {
  return (await pg.pool.query<{ id: string }>(`INSERT INTO asset(type,slug,title,summary,creator_user_id,visibility,review_status)
    VALUES($1,$2,$2,'轻量目录简介',$3,$4,'approved') RETURNING id::text`, [type, slug, user, visibility])).rows[0].id;
}
it("queries exactly one catalog table per list, without bodies, assets, bounties or engine initialization", async () => {
  await asset("genre", "real-genre"); await asset("agent", "real-role");
  const spy = vi.spyOn(db, "queryStrict");
  try {
    for (const [path, table] of [["/api/v1/genres", "genre_catalog"], ["/api/v1/genres/cards", "genre_catalog"], ["/api/v1/agent-prototypes", "agent_catalog"]]) {
      spy.mockClear(); const response = await app.request(path);
      expect(response.status).toBe(200); expect(response.headers.get("server-timing")).toContain("directory;dur=");
      expect(spy).toHaveBeenCalledTimes(1);
      const sql = spy.mock.calls[0][0]; expect(sql).toContain(`FROM ${table}`);
      expect(sql).not.toMatch(/\bJOIN\b|\bFROM asset\b|asset_content|template_bounty/i);
      expect(JSON.stringify(await response.json())).not.toContain('"content"');
    }
  } finally { spy.mockRestore(); }
});
it("synchronizes rename, covers, withdrawal and deletion without exposing another owner's private genre", async () => {
  const id = await asset("genre", "private-genre", "42", "private");
  expect((await genres()).some((g: any) => g.assetId === id)).toBe(false);
  expect((await genres("43")).some((g: any) => g.assetId === id)).toBe(false);
  expect((await genres("42")).some((g: any) => g.assetId === id)).toBe(true);
  await pg.pool.query("UPDATE asset SET title='改名后的流派',cover_url='https://cover.test/a',visibility='public' WHERE id=$1", [id]);
  expect((await genres()).find((g: any) => g.assetId === id)).toMatchObject({ name: "改名后的流派", coverUrl: "https://cover.test/a" });
  await pg.pool.query("UPDATE asset SET review_status='pending' WHERE id=$1", [id]);
  expect((await genres()).some((g: any) => g.assetId === id)).toBe(false);
  await pg.pool.query("DELETE FROM asset WHERE id=$1", [id]);
  expect((await genres("42")).some((g: any) => g.assetId === id)).toBe(false);
});
it("replaces a claimed shell with its published fixed version and keeps the reward metadata in the same table", async () => {
  const shell = (await genres()).find((g: any) => g.id === "apocalypse-farming");
  expect(shell).toMatchObject({ status: "not_started", bountyYuan: 1, bountyAssetId: shell.assetId });
  const winner = await asset("genre", "published-genre");
  await pg.pool.query("UPDATE asset SET graph_id='template-resource:genre:test',version=2 WHERE id=$1", [winner]);
  await pg.pool.query("UPDATE template_bounty SET winner_resource_id=$2 WHERE asset_id=$1", [shell.assetId, winner]);
  const list = await genres(); expect(list.some((g: any) => g.assetId === shell.assetId)).toBe(false);
  expect(list.find((g: any) => g.assetId === winner)).toMatchObject({ status: "ready", resourceVersion: 2, bountyYuan: 1, bountyAssetId: shell.assetId });
});
