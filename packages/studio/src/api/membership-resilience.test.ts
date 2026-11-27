/**
 * 「问不到」≠「不是会员」。
 *
 * 实测故障：本地 token 过期后，sub2api 对订阅查询返回 403。老代码把它当成
 * 「没有有效订阅」，算出 isMember:false，**还 writeAuth 写进了缓存** ——
 * 于是用户在中转站明明看得到订阅有效到 9/27，在焚决里却被挡在门外，
 * 而且重启也不恢复，因为错误结论已经落进 client-auth.json。
 *
 * 401/403/5xx/网络抖动都只说明**这一次没查到**。正确做法是回落到上一次
 * 已知状态，并告诉前端「登录过期了」，而不是宣布这个人不是会员。
 *
 * 第一条用例真的跑一遍这条路径（假的 403 上游 + 真的库），而不是在源码里
 * grep 字符串——grep 只能证明某段文本还在，证明不了行为对。
 */
import { describe, expect, it, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { syncUserFromSub2api, readUser } from "@skoob/core/db";
import {
  createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema,
} from "./test-helpers/pg-store.js";
import { createUserRoutes } from "./user-routes.js";
import { identityMiddleware } from "./auth-context.js";
import { Hono } from "hono";

const ROUTES = new URL("./user-routes.ts", import.meta.url).pathname;

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;
const AUTH = { Authorization: "Bearer expired-token", "X-Skoob-User": "1" };

function membershipApp(): Hono {
  const app = new Hono();
  app.use("/api/v1/*", identityMiddleware);
  app.route("/", createUserRoutes({
    projectRoot: process.cwd(),
    loadProjectConfig: async () => ({ account: { sub2apiUrl: "https://gateway.invalid" } }) as never,
  }));
  return app;
}

describeDb("会员查询失败时的行为", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("membership"); }, 60_000);
  beforeEach(async () => { await pg.truncateAll(); });
  afterAll(async () => { if (pg) await pg.cleanup(); vi.unstubAllGlobals(); });

  it("上游 403：付费权限暂停，标 stale，且不把错误结论写进库", async () => {
    // 库里已知：他是会员，到期还早
    const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
    await syncUserFromSub2api(
      { id: 1, email: "a@example.com", username: "a", role: "user" },
      { isMember: true, plan: "焚决会员-月卡", expiresAt: future },
    );

    // 上游这一次问不到（token 过期）
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ code: 401, message: "Invalid token" }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    )));

    const res = await membershipApp().request(
      "http://x/api/v1/account/membership", { headers: AUTH },
    );
    expect(res.status).toBe(200);
    const json = await res.json() as Record<string, unknown>;

    // 已知镜像不被覆盖，但过时的镜像不能继续授予付费权限。
    expect(json).toMatchObject({
      isMember: false, plan: null, loggedIn: true, stale: true, entitlements: [],
    });

    // 关键：库里那份**没被这次失败改写**。写进去就把错误结论固化了，重启也不恢复。
    const stored = await readUser("1");
    expect(stored).toMatchObject({ isMember: true, memberPlan: "焚决会员-月卡" });

    vi.unstubAllGlobals();
  });
  it("returns the same stale-aware feature snapshot for the account menu and feature endpoint", async () => {
    await syncUserFromSub2api({ id: 1, email: "a@example.com", role: "user" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    const app = membershipApp();
    const status = await app.request("/api/v1/account/status", { headers: AUTH });
    const flags = await app.request("/api/v1/account/membership/features", { headers: AUTH });
    expect(status.headers.get("cache-control")).toBe("no-store");
    expect(flags.headers.get("cache-control")).toBe("no-store");
    const account = await status.json(); const features = await flags.json();
    expect(account.membership.stale).toBe(true); expect(features.stale).toBe(true);
    expect(account.membership.featureAccess).toEqual(Object.fromEntries(features.features.map((f: { key: string; allowed: boolean }) => [f.key, f.allowed])));
    vi.unstubAllGlobals();
  });

});

describe("会员判定按请求、读库", () => {
  it("门禁走请求身份，不再有进程级的「当前登录用户」", async () => {
    const text = await readFile(ROUTES, "utf-8");
    expect(text).toContain("export async function isMemberOf(c: Context)");
    expect(text).toContain("isMemberRequest(c)");
    // 老形态：按 projectRoot 读文件拿身份。
    expect(text).not.toContain("readLocalMembership(projectRoot)");
  });

  it("从 sub2api 拿到的会员结果写进库", async () => {
    const text = await readFile(ROUTES, "utf-8");
    expect(text).toContain("syncUserFromSub2api(");
  });
});

describe("凭证不再落盘", () => {
  it("后端不写 client-auth.json —— 登录态在浏览器", async () => {
    const text = await readFile(ROUTES, "utf-8");
    // 写文件是单用户假设的根：一个进程只有一个「当前登录用户」。
    expect(text).not.toMatch(/writeFile\([^)]*client-auth\.json/u);
  });

  it("登录接口把 token 交给前端", async () => {
    const text = await readFile(ROUTES, "utf-8");
    const login = text.slice(text.indexOf('app.post("/api/v1/account/login"'));
    expect(login.slice(0, 2000)).toContain("access_token: json.data.access_token");
  });

  it("身份来自请求头，不来自文件", async () => {
    const text = await readFile(ROUTES, "utf-8");
    expect(text).toContain("const authOf = async (c: Context)");
    expect(text).toContain("identityOf(c)");
  });
});
