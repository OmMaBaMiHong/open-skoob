/**
 * 桌面授权登录端到端（P0 密钥封堵，2026-10-12，mock 云端 fetch）：
 *   云端实例 = 真实 createUserRoutes（secret 只在它这边读，本机看不到）；
 *   本机实例 = 只有 localCloudProxy + 兜底 handler——**没有任何账号路由**，
 *   start/callback/poll/exchange 四步里本机只透明转发 poll/exchange 两条。
 * 链路：客户端直连云端 start → 中转站授权 → 云端回调换令牌存交接码 →
 *       壳经本机代理轮询领取 → 经本机代理（注入云端 Origin）消费交接码拿令牌。
 */
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { createUserRoutes } from "./user-routes.js";
import { localCloudProxy } from "./local-cloud-proxy.js";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";

const CLOUD = "https://skoob.cc";
const RELAY = "https://relay.invalid";
const VERIFIER = "browser-verifier";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("hex");

describe("桌面授权登录：交换在云端，本机只做透明代理", () => {
  let pg: PgCatalogSchema;
  let cloud: Hono;
  let local: Hono;

  beforeAll(async () => {
    pg = await createPgCatalogSchema("desktop_oauth");
    cloud = createUserRoutes({ projectRoot: process.cwd(), loadProjectConfig: async () => ({ account: { sub2apiUrl: RELAY } } as never) });
    // 本机→云端的唯一通道：代理把请求原样交给云端实例（真实 app.request）
    const toCloud = (async (input: RequestInfo | URL, init?: RequestInit) =>
      cloud.request(String(input), { method: init?.method, headers: init?.headers, body: init?.body })) as typeof fetch;
    local = new Hono();
    local.use("/api/v1/*", localCloudProxy({ origin: () => CLOUD, fetch: toCloud }));
    local.all("/api/v1/*", c => c.json({ from: "local" }));
  }, 60_000);
  afterAll(async () => { await pg.cleanup(); });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("用户取消授权时，经轮询返回原因，不让客户端静默等待十分钟", async () => {
    vi.stubEnv("SKOOB_SUB2API_URL", RELAY);
    vi.stubEnv("SKOOB_SUB2API_PUBLIC_URL", "");
    const start = await cloud.request(`${CLOUD}/api/v1/account/oauth/start?challenge=${CHALLENGE}&desktop=1`);
    const cookie = start.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    await cloud.request(`${CLOUD}/api/v1/account/oauth/callback?error=access_denied&state=${state}`, { headers: { Cookie: cookie } });
    expect(await (await local.request(`/api/v1/account/oauth/desktop-poll?challenge=${CHALLENGE}`)).json()).toEqual({ error: "access_denied" });
    expect(await (await local.request(`/api/v1/account/oauth/desktop-poll?challenge=${CHALLENGE}`)).json()).toEqual({ waiting: true });
  });

  it("start 本机不拦、云端换令牌、poll/exchange 经代理完成登录", async () => {
    // resolveSub2apiUrl 先读环境变量（开发机 .env 里有生产中转站地址），显式压住
    vi.stubEnv("SKOOB_SUB2API_URL", RELAY);
    vi.stubEnv("SKOOB_SUB2API_PUBLIC_URL", "");
    // 1. 客户端（系统浏览器）直连云端发起授权——本机根本不参与，也无 secret 可碰
    const start = await cloud.request(`${CLOUD}/api/v1/account/oauth/start?returnTo=${encodeURIComponent("https://skoob.cc/")}&challenge=${CHALLENGE}&desktop=1`);
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("location")!);
    expect(authorize.origin).toBe(RELAY);
    expect(authorize.searchParams.get("client_id")).toBeTruthy();
    const state = authorize.searchParams.get("state")!;
    const cookie = start.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");

    // start 不走代理：302 + set-cookie 会被代理的 DROP_RESPONSE_HEADERS 打断，
    // 所以客户端必须直连云端；本机即使收到也只落本地兜底（不转发、不换令牌）。
    const localStart = await local.request(`/api/v1/account/oauth/start?challenge=${CHALLENGE}&desktop=1`);
    expect(await localStart.json()).toEqual({ from: "local" });

    // 2. 中转站授权 → 回调落在云端：云端用自己这边的 secret 换令牌（mock 中转站）
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === `${RELAY}/api/v1/oauth/token`) {
        return new Response(JSON.stringify({ code: 0, data: { access_token: "cloud-issued-token", user: { id: "alice" } } }), { headers: { "Content-Type": "application/json" } });
      }
      // 登录即对账（syncGatewayKeys）打中转站 Key 列表：失败不挡登录，回调内兜底
      return new Response("{}", { status: 500 });
    }));
    const callback = await cloud.request(`${CLOUD}/api/v1/account/oauth/callback?code=relay-code&state=${state}`, { headers: { Cookie: cookie } });
    // 桌面分支：不 302 回前端，返回「授权成功」页（用户点「回到焚诀客户端」走深链聚焦）
    expect(callback.status).toBe(200);
    expect(await callback.text()).toContain("授权成功");

    // 3. 壳轮询：经本机代理从云端的进程内 Map 领到一次性交接码
    const poll = await local.request(`/api/v1/account/oauth/desktop-poll?challenge=${CHALLENGE}`);
    expect(poll.status).toBe(200);
    const { code } = (await poll.json()) as { code?: string };
    expect(code).toBeTruthy();

    // 4. 换令牌：经本机代理（注入云端 Origin 过白名单）消费交接码，前端拿到的就是令牌
    const exchange = await local.request("/api/v1/account/oauth/exchange", {
      method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost" }, body: JSON.stringify({ code, verifier: VERIFIER }),
    });
    expect(exchange.status).toBe(200);
    expect(await exchange.json()).toEqual({ token: "cloud-issued-token", userId: "alice" });
    // 交接码一次性：重放即失效
    const replay = await local.request("/api/v1/account/oauth/exchange", {
      method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost" }, body: JSON.stringify({ code, verifier: VERIFIER }),
    });
    expect(replay.status).toBe(401);
  });
});
