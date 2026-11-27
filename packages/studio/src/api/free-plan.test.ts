import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { FREE_ROUTES, freeRouteEntitlement, parseFreePlan, type FreePlan } from "./free-plan.js";
import { registerFreePlanRoutes, verifyOfficialModelKey } from "./free-plan-routes.js";
import { resolveServicePreset } from "@skoob/core";

const defaults = (): FreePlan => ({ id: "free", name: "Free 免费套餐", enabled: true, entitlements: ["brainstorm.read", "hotboard.read", "templates.read"] });
afterEach(() => vi.unstubAllGlobals());
describe("Free plan endpoint authorization", () => {
  it("preserves private versioned image caching after rights checks, including conditional refresh", async () => {
    let plan = defaults(); const app = new Hono();
    registerFreePlanRoutes(app, { loadPlan: async () => plan, verifyKey: async () => {} });
    app.get("/api/v1/tianmo/brainstorm/cards/bs-a/image", c => {
      expect(c.req.header("authorization")).toBeUndefined();
      const headers = { "Content-Type": "image/webp", "Cache-Control": "public, max-age=31536000, immutable", ETag: '"image-v1"' };
      return new Response(c.req.header("if-none-match") ? null : "webp", { status: c.req.header("if-none-match") ? 304 : 200, headers });
    });
    const path = "/api/v1/open/catalog/tianmo/brainstorm/cards/bs-a/image?v=cover-1&variant=preview-v1";
    const headers = { Authorization: "Bearer fixture-key" };
    const first = await app.request(path, { headers });
    expect(first.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(first.headers.get("vary")).toContain("Authorization");
    expect(first.headers.get("etag")).toBe('"image-v1"');
    expect((await app.request(path, { headers: { ...headers, "If-None-Match": '"image-v1"' } })).status).toBe(304);
    plan = { ...plan, entitlements: [] };
    const denied = await app.request(path, { headers: { ...headers, "If-None-Match": '"image-v1"' } });
    expect(denied.status).toBe(403); expect(denied.headers.get("cache-control")).toContain("no-store");
  });
  it("serves only the selected Key model catalog under the configurable models.use right", async () => {
    let plan = { ...defaults(), entitlements: [...defaults().entitlements, "models.use"] } as FreePlan;
    const upstream = vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-key");
      return Response.json({ data: [{ id: "allowed:free" }] });
    });
    vi.stubGlobal("fetch", upstream);
    const app = new Hono(); registerFreePlanRoutes(app, { loadPlan: async () => plan, verifyKey: async () => {} });
    const path = "/api/v1/open/catalog/models"; const headers = { Authorization: "Bearer fixture-key" };
    expect((await app.request(path)).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
    const response = await app.request(path, { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: [{ id: "allowed:free" }] });
    plan = defaults();
    expect((await app.request(path, { headers })).status).toBe(403);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(() => parseFreePlan({ ...defaults(), entitlements: ["models.use"] })).not.toThrow();
  });
  it("only maps reviewed GET routes and rejects paid rights or arbitrary route configuration", () => {
    for (const route of FREE_ROUTES) expect(freeRouteEntitlement("GET", route.path.replace(":id", "public-asset"))).toBe(route.entitlement);
    for (const path of ["/tianwang/catalog/books", "/tianmo/inspiration/plan", "/genres/a/use", "/genres/a%2Fcluster/cluster", "/admin", "/covers/file/asset/../secret"]) expect(freeRouteEntitlement("GET", path)).toBeNull();
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect(freeRouteEntitlement(method, "/genres")).toBeNull();
    expect(() => parseFreePlan({ ...defaults(), entitlements: ["world.simulate"] })).toThrow();
    expect(() => parseFreePlan({ ...defaults(), enabled: "true" })).toThrow();
  });
  it("enforces Key and configured rights at the cloud, leaves website preview unchanged and strips caller identity", async () => {
    let plan = defaults(); const verify = vi.fn(async () => {}); const app = new Hono();
    registerFreePlanRoutes(app, { loadPlan: async () => plan, verifyKey: verify });
    const read = vi.fn();
    app.get("/api/v1/genres", c => { read(); return c.json({ genres: [{ id: "public" }], auth: c.req.header("authorization") ?? null, user: c.req.header("x-skoob-user") ?? null, cookie: c.req.header("cookie") ?? null, query: c.req.query() }); });
    const headers = { Authorization: "Bearer fixture-key", "X-Skoob-User": "admin", Cookie: "identity=admin" };
    const path = "/api/v1/open/catalog/genres";
    expect((await app.request(path)).status).toBe(401); expect(read).not.toHaveBeenCalled();
    const response = await app.request(path + "?uid=admin&userId=admin&access_token=admin&type=agent", { headers });
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ genres: [{ id: "public" }], auth: null, user: null, cookie: null, query: { type: "agent" } });
    expect(await (await app.request("/api/v1/open/access", { headers })).json()).toMatchObject({ ready: true, isMember: false, entitlements: plan.entitlements });
    expect(verify).toHaveBeenCalledTimes(1);
    plan = { ...plan, entitlements: ["brainstorm.read"] };
    expect((await app.request(path, { headers })).status).toBe(403);
    expect(read).toHaveBeenCalledTimes(1); // config change applies even while Key verification is cached
    for (const bad of ["/api/v1/open/catalog/account/status", "/api/v1/open/catalog/tianmo/inspiration/plan"]) expect((await app.request(bad, { headers })).status).toBe(403);
    expect((await app.request(path, { method: "POST", headers })).status).toBe(403);
    plan = { ...plan, enabled: false };
    expect((await app.request("/api/v1/open/access", { headers })).status).toBe(403);
    expect((await app.request("/api/v1/genres")).status).toBe(200);
    expect((await (await app.request("/api/v1/account/free-plan")).json()).plan.enabled).toBe(false);
  });
  it("checks expiry availability in addition to billing and does not create keys or run models", async () => {
    let expired = false;
    const network = vi.fn(async (url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-key"); expect(init.method).toBeUndefined();
      if (url.endsWith("/sub2api/billing")) return Response.json({ object: "sub2api.key_billing", schema_version: 1, billing_scope: "token" });
      // 服务基址随 .env 走（本地是 accounts.localhost:8080，线上是 lai.gaotk.com）——
      // 和实现用同一个 resolveServicePreset 推导，不写死域名。
      expect(url).toBe(`${resolveServicePreset("gaotk")!.baseUrl}/models`);
      return expired ? Response.json({ code: "API_KEY_EXPIRED", message: "API key 已过期" }, { status: 403 }) : Response.json({ data: [] });
    });
    vi.stubGlobal("fetch", network);
    await verifyOfficialModelKey("fixture-key"); expect(network).toHaveBeenCalledTimes(2);
    expired = true;
    await expect(verifyOfficialModelKey("fixture-key")).rejects.toMatchObject({ code: "API_KEY_EXPIRED" });
    const app = new Hono(); registerFreePlanRoutes(app, { loadPlan: async () => defaults() });
    expect((await app.request("/api/v1/open/access", { headers: { Authorization: "Bearer fixture-key" } })).status).toBe(403);
  });
  it.each([
    [403, "INSUFFICIENT_BALANCE", "Insufficient account balance", "余额不足"],
    [429, "USAGE_LIMIT_EXCEEDED", 'error: code=429 reason="MONTHLY_LIMIT_EXCEEDED" message="monthly usage limit exceeded"', "套餐月额度已用完"],
    [403, "API_KEY_EXPIRED", "API key 已过期", "Key 已过期"],
    [503, "UPSTREAM_UNAVAILABLE", "upstream unavailable", "upstream unavailable"],
  ])("preserves actual upstream %s %s on Free access and model browsing", async (status, code, message, expected) => {
    const network = vi.fn(async (url: string) => url.endsWith("/sub2api/billing")
      ? Response.json({ object: "sub2api.key_billing", schema_version: 1, billing_scope: "token" })
      : Response.json({ code, message }, { status }));
    vi.stubGlobal("fetch", network);
    const app = new Hono(); registerFreePlanRoutes(app, { loadPlan: async () => defaults() });
    const response = await app.request("/api/v1/open/access?refresh=1", { headers: { Authorization: "Bearer selected-key" } });
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code, message: expect.stringContaining(expected) } });
    const catalog = new Hono(); registerFreePlanRoutes(catalog, { loadPlan: async () => ({ ...defaults(), entitlements: ["models.use"] }), verifyKey: async () => {} });
    const failed = await catalog.request("/api/v1/open/catalog/models", { headers: { Authorization: "Bearer selected-key" } });
    expect(failed.status).toBe(status);
    expect(await failed.json()).toMatchObject({ error: { code, message: expect.stringContaining(expected) } });
    expect(network.mock.calls.every(([url]) => !url.includes("completions"))).toBe(true);
  });

  it("fails closed on configuration failure and does not forward to a public handler", async () => {
    const app = new Hono(); registerFreePlanRoutes(app, { loadPlan: async () => { throw Error("database failure"); }, verifyKey: async () => {} });
    app.get("/api/v1/genres", c => c.json({ private: "must not reach" }));
    const response = await app.request("/api/v1/open/catalog/genres", { headers: { Authorization: "Bearer valid" } });
    expect(response.status).toBe(503); expect(await response.text()).not.toContain("database failure");
  });
});
