import { Hono } from "hono";
import { cors } from "hono/cors";
import { afterEach, expect, it, vi } from "vitest";
import { apiCacheDefaults, createCatalogResponseCache } from "./catalog-response-cache.js";
vi.mock("./auth-context.js", () => ({ identityOf: async (c: any) => ({ userId: c.req.header("x-test-user") ?? null }) }));
afterEach(() => vi.useRealTimers());
function fixture() {
  const app = new Hono(); let calls = 0; let visible = true;
  app.use("*", cors({ credentials: true }));
  app.use("*", apiCacheDefaults);
  app.use("*", async (c, next) => c.req.header("x-blocked") ? c.json({ denied: true }, 401) : next());
  app.use("*", createCatalogResponseCache());
  app.get("/api/v1/tianwang/catalog", c => { calls++; return c.json({ owner: c.req.header("x-test-user"), books: visible ? ["book"] : [] }); });
  app.put("/api/v1/deconstructions/book/publication", c => { visible = false; return c.json({ ok: true }); });
  app.post("/api/v1/tianmo/brainstorm/events", c => c.json({ ok: true }));
  app.get("/api/v1/account/status", c => { calls++; return c.json({ ok: true }); });
  const child = new Hono();
  child.get("/api/v1/image", () => new Response("image", { headers: { "Cache-Control": "public, max-age=86400" } }));
  app.route("/", child);
  const get = (extra = {}) => app.request("/api/v1/tianwang/catalog", { headers: { "x-test-user": "alice", ...extra } });
  return { app, get, calls: () => calls };
}
it("preserves explicit image caching while private endpoints stay no-store", async () => {
  const { app } = fixture();
  expect((await app.request("/api/v1/image")).headers.get("cache-control")).toBe("public, max-age=86400");
  expect((await app.request("/api/v1/account/status")).headers.get("cache-control")).toBe("private, no-store");
});
it("reads new signed gallery URLs on each single-character profile request", async () => {
  const { app } = fixture();
  let reads = 0;
  app.get("/api/v1/tianyan/agents/:uid", c => c.json({ agent: { media: { url: `signed-${++reads}` } } }));
  const path = "/api/v1/tianyan/agents/character";
  const first = await app.request(path);
  expect(first.headers.get("cache-control")).toBe("private, no-store");
  expect(await first.json()).toEqual({ agent: { media: { url: "signed-1" } } });
  expect(await (await app.request(path)).json()).toEqual({ agent: { media: { url: "signed-2" } } });
});
it("reuses a scoped catalog and responds 304 without loading data again", async () => {
  const f = fixture(); const first = await f.get(); const etag = first.headers.get("etag");
  expect(etag).toBeTruthy(); expect(first.headers.get("cache-control")).toBe("private, no-cache");
  expect((await f.get({ "if-none-match": etag! })).status).toBe(304);
  expect(await (await f.get({ "x-test-user": "bob", "if-none-match": etag! })).json()).toMatchObject({ owner: "bob" });
  expect((await f.get({ "x-blocked": "1", "if-none-match": etag! })).status).toBe(401);
  expect(f.calls()).toBe(2);
});
it("withdrawal invalidates other viewers immediately, impressions do not", async () => {
  const f = fixture(); const etag = (await f.get()).headers.get("etag")!;
  await f.app.request("/api/v1/tianmo/brainstorm/events", { method: "POST" });
  await f.get(); expect(f.calls()).toBe(1);
  await f.app.request("/api/v1/deconstructions/book/publication", { method: "PUT" });
  const next = await f.get({ "if-none-match": etag });
  expect(next.status).toBe(200); expect(await next.json()).toMatchObject({ books: [] }); expect(f.calls()).toBe(2);
});
it.each(["/api/v1/template-resources/1/publish", "/api/v1/template-bounties/1/reward"])("invalidates directories after %s", async path => {
  const f = fixture(); f.app.post(path, c => c.json({ ok: true }));
  await f.get(); await f.app.request(path, { method: "POST" }); await f.get(); expect(f.calls()).toBe(2);
});
it.each(['/api/v1/skills/14/install', '/api/v1/skills/14/uninstall', '/api/v1/capabilities/14/subscription'])("refreshes skill metadata and market binding state after %s", async path => {
  const f = fixture(); let bound = true;
  f.app.get('/api/v1/skills', c => c.json({ skills: bound ? ['14'] : [] }));
  f.app.get('/api/v1/skills/store', c => c.json({ installed: bound }));
  f.app.post(path, c => { bound = false; return c.json({ ok: true }); });
  const catalogue = await f.app.request('/api/v1/skills');
  const market = await f.app.request('/api/v1/skills/store');
  await f.app.request(path, { method: 'POST' });
  const next = await f.app.request('/api/v1/skills', { headers: { 'if-none-match': catalogue.headers.get('etag')! } });
  expect(next.status).toBe(200); expect(await next.json()).toEqual({ skills: [] });
  const nextMarket = await f.app.request('/api/v1/skills/store', { headers: { 'if-none-match': market.headers.get('etag')! } });
  expect(nextMarket.status).toBe(200); expect(await nextMarket.json()).toEqual({ installed: false });
});
it("keeps catalog entries until mutation or explicit refresh, and never caches account data", async () => {
  vi.useFakeTimers(); const f = fixture();
  await f.get(); await f.get(); expect(f.calls()).toBe(1);
  await f.get({ "x-skoob-refresh": "1" }); expect(f.calls()).toBe(2);
  vi.advanceTimersByTime(60_001); await f.get(); expect(f.calls()).toBe(2);
  await f.app.request("/api/v1/account/status"); await f.app.request("/api/v1/account/status"); expect(f.calls()).toBe(4);
});

it.each(["/api/v1/genres", "/api/v1/genres/cards", "/api/v1/tianwang/catalog/books"])("isolates owner, anonymous and other-user responses at %s", async path => {
  const f = fixture(); let reads = 0;
  f.app.get(path, c => { reads++; const user = c.req.header("x-test-user") ?? null; return c.json({ items: user ? ["public", `${user}-private`] : ["public"] }); });
  const request = (user?: string, etag?: string) => f.app.request(path, { headers: { ...(user ? { "x-test-user": user } : {}), ...(etag ? { "if-none-match": etag } : {}) } });
  const owner = await request("alice"); const etag = owner.headers.get("etag")!;
  expect(await owner.json()).toEqual({ items: ["public", "alice-private"] });
  expect(await (await request(undefined, etag)).json()).toEqual({ items: ["public"] });
  expect(await (await request("bob", etag)).json()).toEqual({ items: ["public", "bob-private"] });
  expect((await request("alice", etag)).status).toBe(304); expect(reads).toBe(3);
});

it("caches the overview per viewer, bypasses refresh, and invalidates after book changes", async () => {
  const f = fixture(); let reads = 0;
  f.app.get("/api/v1/knowledge-graph/overview", c => { reads++; return c.json({ nodes: [c.req.header("x-test-user")], edges: [] }); });
  f.app.post("/api/v1/books/book/confirm", c => c.json({ ok: true }));
  const get = (user = "alice", refresh = false) => f.app.request("/api/v1/knowledge-graph/overview", { headers: { "x-test-user": user, ...(refresh ? { "x-skoob-refresh": "1" } : {}) } });
  await get(); expect((await get()).headers.get("x-skoob-catalog-cache")).toBe("HIT");
  expect(await (await get("bob")).json()).toMatchObject({ nodes: ["bob"] });
  await get("alice", true); expect(reads).toBe(3);
  await f.app.request("/api/v1/books/book/confirm", { method: "POST" });
  await get(); expect(reads).toBe(4);
});
