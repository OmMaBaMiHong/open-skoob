import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installSub2apiResolver, platformAdminOnly } from "./auth-context.js";

vi.mock("@skoob/core/db", () => ({
  readUser: async (id: string) => ({ id, status: "active", email: id === "owner" ? "admin@example.com" : `${id}@example.com`, role: id === "relay-admin" ? "admin" : "user" }),
  queryStrict: vi.fn(), syncUserFromSub2api: vi.fn(),
}));

beforeEach(() => {
  // Verify real token-to-user matching, not the Vitest identity shortcut.
  vi.stubEnv("VITEST", "false");
  installSub2apiResolver(async () => "https://relay.invalid");
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const token = new Headers(init?.headers).get("Authorization")?.replace("Bearer ", "");
    return token && token !== "invalid" ? Response.json({ data: { id: token } }) : Response.json({}, { status: 401 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); installSub2apiResolver(async () => ""); });

it("denies anonymous, ordinary, relay-admin and forged-owner requests before any environment import", async () => {
  const importEnvironment = vi.fn();
  const app = new Hono().post("/import", platformAdminOnly, c => { importEnvironment(); return c.json({ ok: true }); });
  for (const [token, user] of [["", ""], ["reader", "reader"], ["relay-admin", "relay-admin"], ["reader", "owner"], ["invalid", "owner"]]) {
    const response = await app.request("/import", { method: "POST", headers: { Authorization: `Bearer ${token}`, "X-Skoob-User": user } });
    expect(response.status).toBe(403);
  }
  expect(importEnvironment).not.toHaveBeenCalled();
  expect((await app.request("/import", { method: "POST", headers: { Authorization: "Bearer owner", "X-Skoob-User": "owner" } })).status).toBe(200);
  expect(importEnvironment).toHaveBeenCalledOnce();
});

it("installs the guard on the legacy import endpoint before its handler", () => {
  const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
  expect(/app\.post\("\/api\/v1\/services\/config\/import-env",\s*platformAdminOnly,/.test(source)).toBe(true);
});

it("records a verified stable Ruoyi actor across permission-cache hits", async () => {
  const { adminActorOf } = await import("./auth-context.js");
  const fetch = vi.fn(async () => Response.json({ data: { user: { id: 42 }, permissions: ["skoob:admin"] } }));
  vi.stubGlobal("fetch", fetch);
  const app = new Hono().get("/actor", platformAdminOnly, async c => c.json({ actor: await adminActorOf(c) }));
  for (let i = 0; i < 2; i++) {
    const response = await app.request("/actor", { headers: { Authorization: "Bearer unique-cost-audit-42", "X-Actor-Id": "attacker" } });
    expect(await response.json()).toEqual({ actor: "ruoyi:42" });
  }
  expect(fetch).toHaveBeenCalledTimes(1);
});
