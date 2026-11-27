import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const state = vi.hoisted(() => ({ granted: false, ownerless: false, public: false, price: 0, userId: "buyer" }));

vi.mock("@skoob/core/db", async original => ({
  ...await original<object>(),
  deconstructionCompletedSql: () => "true",
  queryStrict: vi.fn(async (sql: string) => {
    if (sql.includes("FROM book WHERE")) return [];
    if (sql.includes("FROM book_catalog")) return [{ slug: "same-book", graph_id: state.public ? "public-graph" : "private-graph", asset_id: state.public ? "13" : "12" }];
    if (sql.includes("FROM asset")) return [
      { id: "12", slug: "same-book", graph_id: "private-graph", creator_user_id: state.ownerless ? null : "seller", visibility: "private", review_status: "pending" },
      { id: "13", slug: "same-book", graph_id: "public-graph", creator_user_id: "seller", visibility: "public", review_status: "pending", origin: "deconstructed", lifecycle: "ready", unlock_price_yuan: String(state.price) },
    ];
    return [];
  }),
  hasReuseGrant: vi.fn(async () => state.granted),
  getUnlockConfig: vi.fn(async () => ({ enabled: false, tiers: [], minGraphEntities: 50 })),
}));
vi.mock("./auth-context.js", () => ({
  identityOf: vi.fn(async () => ({ loggedIn: true, userId: state.userId })),
  currentIdentity: vi.fn(() => ({ loggedIn: true, userId: state.userId })),
  bearerToken: vi.fn(() => null),
  requireEntitlement: vi.fn(),
}));

import { assertGraphAccessInContext, graphAccessGate, assetAccessGate } from "./resource-access.js";

beforeEach(() => { state.granted = false; state.ownerless = false; state.public = false; state.price = 0; state.userId = "buyer"; });
describe("book graph identity", () => {
  it("paid public metadata is visible but content requires the same purchase grant", async () => {
    state.public = true; state.price = 2;
    const app = new Hono();
    app.get("/meta", async c => await assetAccessGate(c, "book", "13", false, true) ?? c.json({ ok: true }));
    app.get("/content", async c => await assetAccessGate(c, "book", "13", true) ?? c.json({ ok: true }));
    expect((await app.request("/meta")).status).toBe(200);
    const denied = await app.request("/content");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: "UNLOCK_REQUIRED", unlock: { priceYuan: 2 } } });
    await expect(assertGraphAccessInContext("public-graph", true)).rejects.toMatchObject({ code: "UNLOCK_REQUIRED" });
    state.granted = true;
    expect((await app.request("/content")).status).toBe(200);
    await expect(assertGraphAccessInContext("public-graph", true)).resolves.toBeUndefined();
  });
  it("the owner uses a private asset without purchasing it", async () => {
    state.userId = "seller";
    const app = new Hono();
    app.get("/content", async c => await assetAccessGate(c, "book", "12", true) ?? c.json({ ok: true }));
    expect((await app.request("/content")).status).toBe(200);
  });
  it("does not let a public asset with the same slug unlock a different private graph", async () => {
    state.granted = false;
    state.ownerless = false;
    state.public = false;
    const app = new Hono();
    app.get("/graph", async (c) => await graphAccessGate(c, "private-graph") ?? c.json({ ok: true }));
    expect((await app.request("/graph")).status).toBe(404);
    await expect(assertGraphAccessInContext("private-graph")).rejects.toMatchObject({ status: 404, code: "RESOURCE_NOT_FOUND" });
  });

  it("rejects an old grant for a private platform asset without a creator", async () => {
    state.granted = true;
    state.ownerless = true;
    state.public = false;
    const app = new Hono();
    app.get("/graph", async (c) => await graphAccessGate(c, "private-graph") ?? c.json({ ok: true }));
    expect((await app.request("/graph")).status).toBe(404);
    await expect(assertGraphAccessInContext("private-graph")).rejects.toMatchObject({ status: 404 });
  });

  it("lets a reader reuse approved public deconstructions without purchasing a private-book grant", async () => {
    state.granted = false; state.public = true;
    const app = new Hono();
    app.get("/graph", async c => await graphAccessGate(c, "public-graph", true) ?? c.json({ ok: true }));
    app.get("/asset", async c => await assetAccessGate(c, "book", "public-graph", true) ?? c.json({ ok: true }));
    expect((await app.request("/graph")).status).toBe(200);
    expect((await app.request("/asset")).status).toBe(200);
    await expect(assertGraphAccessInContext("public-graph", true)).resolves.toBeUndefined();
  });
});
