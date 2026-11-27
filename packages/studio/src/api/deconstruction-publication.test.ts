import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { Hono } from "hono";
import { apiCacheDefaults, createCatalogResponseCache } from "./catalog-response-cache.js";
import { identityOf } from "./auth-context.js";
import { TianwangNovelSkillTools } from "@skoob/core";
import { queryStrict, registerAsset } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { registerDeconstructionPublicationRoutes } from "./deconstruction-publication.js";
import { registerDeconstructionOriginalRoute } from "./deconstruction-original.js";
import { bookGraphScope, graphAccessGate, visibleTemplateIds } from "./resource-access.js";
import { deconstructionMutationGate } from "./deconstruction-access.js";
import { publicUploadedTemplateGroup } from "./public-uploaded-templates.js";
let pg: PgCatalogSchema;
const app = new Hono();
app.use("*", apiCacheDefaults);
app.use("*", createCatalogResponseCache());
app.get("/api/v1/tianwang/catalog", async c => c.json({ books: [...await visibleTemplateIds("book", (await identityOf(c)).userId)] }));
app.use('/api/v1/deconstructions/:slug/*', deconstructionMutationGate);
registerDeconstructionPublicationRoutes(app);
registerDeconstructionOriginalRoute(app);
app.get('/view/:slug', async c => await graphAccessGate(c, c.req.param('slug')) ?? c.json({ ok: true }));
const headers = (user: string) => ({ Authorization: 'Bearer publication-test', 'X-Skoob-User': user });
const path = '/api/v1/deconstructions/alice-book/publication';
const toggle = (user: string, value: unknown) => app.request(path, { method: 'PUT', headers: headers(user), body: JSON.stringify({ public: value }) });
beforeAll(async () => {
  pg = await createPgCatalogSchema('publication');
}, 60_000);
beforeEach(async () => {
  await queryStrict("DELETE FROM book_catalog WHERE slug='alice-book'", []);
  await queryStrict("DELETE FROM asset WHERE slug='alice-book'", []);
  await queryStrict("DELETE FROM book WHERE slug='alice-book'", []);
  await queryStrict("INSERT INTO book(slug,title,config,owner_user_id) VALUES ('alice-book','test','{}','alice')", []);
  await registerAsset({ type: 'book', slug: 'alice-book', title: 'test', creatorUserId: 'alice', graphId: 'alice-book' });
  await queryStrict("INSERT INTO book_catalog(slug,title,stage,deconstruction_status,graph_id,source_blob_key,agent_count,asset_id) SELECT slug,title,'ready','ready',slug,'test-source',1,id FROM asset WHERE slug='alice-book'", []);
  await queryStrict(`UPDATE book_catalog SET book_chapters=10,scope_chapters=10,deconstructed_at=now(),audit_report='{"passed":true}' WHERE slug='alice-book'`, []);
}, 60_000);
afterAll(async () => { await pg?.cleanup(); });

it('publishes immediately and rejects withdrawal through the API and database', async () => {
  expect((await app.request('/view/alice-book', { headers: headers('bob') })).status).toBe(404);
  expect(await (await app.request(path, { headers: headers('alice') })).json()).toMatchObject({ public: false, canManage: true, canPublish: true });
  expect((await toggle('bob', true)).status).toBe(404);
  await app.request('/api/v1/tianwang/catalog', { headers: headers('bob') });
  expect((await toggle('alice', true)).status).toBe(200);
  expect((await queryStrict("SELECT visibility,review_status FROM asset WHERE slug='alice-book'", []))[0]).toMatchObject({ visibility: 'public', review_status: 'approved' });
  expect(await visibleTemplateIds('book', 'bob')).toContain('alice-book');
  const published = await app.request('/api/v1/tianwang/catalog', { headers: headers('bob') });
  expect(await published.json()).toMatchObject({ books: expect.arrayContaining(['alice-book']) });
  expect((await app.request('/view/alice-book', { headers: headers('bob') })).status).toBe(200);
  expect(await (await app.request(path, { headers: headers('bob') })).json()).toMatchObject({ public: true, canManage: false });
  expect((await app.request('/api/v1/deconstructions/alice-book/chapters/1/original', { headers: headers('bob') })).status).toBe(404);
  expect((await toggle('bob', false)).status).toBe(404);
  const publicBooks = await queryStrict<any>("SELECT id::text,slug,title,author,summary,tags,cover_url FROM asset WHERE type='book' AND visibility='public' AND review_status='approved'", []);
  expect((await publicUploadedTemplateGroup(publicBooks, []))[0]?.books[0]).toMatchObject({ slug: 'alice-book', deconstructionStatus: 'ready' });
  await registerAsset({ type: 'book', slug: 'alice-book', title: 'refreshed', visibility: 'private', preserveVisibility: true });
  expect((await app.request('/view/alice-book', { headers: headers('bob') })).status).toBe(200);
  expect((await toggle('alice', false)).status).toBe(409);
  expect(await visibleTemplateIds('book', 'bob')).toContain('alice-book');
  await expect(queryStrict("UPDATE asset SET visibility='private' WHERE slug='alice-book'", [])).rejects.toThrow(/cannot become private/);
  expect((await toggle('alice', true)).status).toBe(200);
  expect((await app.request('/view/alice-book', { headers: headers('alice') })).status).toBe(200);
  expect((await queryStrict("SELECT stage FROM book_catalog WHERE slug='alice-book'", []))[0]).toMatchObject({ stage: 'ready' });
});

it('rejects malformed input and incomplete publication, while allowing an owner to turn sharing off', async () => {
  expect((await toggle('alice', 'true')).status).toBe(400);
  await queryStrict("UPDATE book_catalog SET stage='chaptering',deconstruction_status='in_progress',scope_chapters=2,deconstructed_at=NULL WHERE slug='alice-book'", []);
  expect((await toggle('alice', true)).status).toBe(409);
  expect((await toggle('alice', false)).status).toBe(200);
  expect((await app.request(path, { method: 'PUT', body: JSON.stringify({ public: true }) })).status).toBe(404);
});

it("does not publish a partial book merely because an old ten-chapter completion timestamp exists", async () => {
  await queryStrict("UPDATE book_catalog SET stage='profiling',deconstruction_status='in_progress',book_chapters=364,scope_chapters=10,deconstructed_at=now(),paused_at=now() WHERE slug='alice-book'", []);
  expect(await (await app.request(path, { headers: headers('alice') })).json()).toMatchObject({ canPublish: false });
  expect((await toggle('alice', true)).status).toBe(409);
});

it("bulk graph scope hides private assets even with a grant, and reveals paid contents only after purchase", async () => {
  const [asset] = await queryStrict<{ id: string }>("SELECT id::text FROM asset WHERE slug='alice-book'", []);
  await queryStrict("INSERT INTO decon_reuse_grant(asset_id,asset_slug,user_id) VALUES ($1,'alice-book','bob')", [asset!.id]);
  expect((await bookGraphScope("alice")).readableGraphs).toContain("alice-book");
  expect((await bookGraphScope("bob")).visibleGraphs).not.toContain("alice-book");
  expect((await bookGraphScope(null)).visibleGraphs).not.toContain("alice-book");
  await queryStrict("UPDATE asset SET visibility='public',unlock_price_yuan=2 WHERE slug='alice-book'", []);
  expect((await bookGraphScope(null)).visibleGraphs).toContain("alice-book");
  expect((await bookGraphScope(null)).readableGraphs).not.toContain("alice-book");
  expect((await bookGraphScope("bob")).readableGraphs).toContain("alice-book");
  await queryStrict("UPDATE asset SET unlock_price_yuan=0 WHERE slug='alice-book'", []);
  expect((await bookGraphScope(null)).readableGraphs).toContain("alice-book");
});

it("Skill listing cannot borrow public access from another book whose graph ID is a prefix", async () => {
  await queryStrict("INSERT INTO asset(type,slug,title,graph_id,creator_user_id,visibility) VALUES ('book','prefix-a','public','prefix-a','alice','public'),('book','prefix-a-private','private','prefix-a-private','alice','private')", []);
  for (const id of ["prefix-a", "prefix-a-private"]) {
    const skillId = `novel-source-${id}-${"b".repeat(12)}`;
    const [skill] = await queryStrict<{ id: string }>("INSERT INTO asset(type,slug,title) VALUES ('skill',$1,'skill') RETURNING id::text", [skillId]);
    await queryStrict("INSERT INTO asset_content(asset_id,path,content) VALUES ($1,'novel-skill.json',$2)", [skill!.id, JSON.stringify({ kind: "novel-source", id: skillId, name: id, sourceBookId: id })]);
  }
  const listed = await new TianwangNovelSkillTools({ port: {} as never }).listNovelSkills("bob");
  expect(listed.map(s => s.sourceBookId)).toContain("prefix-a");
  expect(listed.map(s => s.sourceBookId)).not.toContain("prefix-a-private");
});
