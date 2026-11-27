/**
 * 本地客户端：平台数据转云端、授权登录回环地址、首次认人同步、模型选择同步。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { isCloudRoute, isLocalFirstFallback, localCloudProxy } from "./local-cloud-proxy.js";
import { createLocalLoginBootstrap, syncModelSelectionFromCloud } from "./local-runtime.js";

const CLOUD = "https://cloud.test";

function appWith(fetchImpl: typeof fetch, local: (path: string) => Response | null = () => null) {
  const app = new Hono();
  app.use("/api/v1/*", localCloudProxy({ origin: () => CLOUD, fetch: fetchImpl }));
  app.all("/api/v1/*", c => local(c.req.path) ?? c.json({ from: "local" }));
  return app;
}

describe("平台数据转云端", () => {
  it("只转平台数据；用户自己的书、图谱留在本机", () => {
    for (const path of ["/api/v1/tianmo/brainstorm/cards", "/api/v1/tianmo/model-eval/reports", "/api/v1/genres", "/api/v1/genres/x/cluster", "/api/v1/agent-prototypes", "/api/v1/announcements", "/api/v1/deai/zhuque"]) {
      expect(isCloudRoute(path, "GET") || isCloudRoute(path, "POST")).toBe(true);
    }
    for (const path of ["/api/v1/books", "/api/v1/books/a/chapters/1", "/api/v1/deai/detect", "/api/v1/tianmoX"]) {
      expect(isCloudRoute(path, "GET")).toBe(false);
    }
    expect(isLocalFirstFallback("/api/v1/tianyan/graph/data/g", "GET")).toBe(true);
    // 朱雀配置只读：改配置是平台管理员在云端做的事
    expect(isCloudRoute("/api/v1/deai/zhuque-config", "GET")).toBe(true);
    expect(isCloudRoute("/api/v1/deai/zhuque-config", "PUT")).toBe(false);
  });

  it("带着用户令牌与来源转发，回包原样返回", async () => {
    const fetchImpl = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
      expect(String(url)).toBe(`${CLOUD}/api/v1/tianmo/brainstorm/cards?limit=2`);
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer t");
      expect(headers.get("x-skoob-user")).toBe("1");
      expect(headers.get("cookie")).toBeNull();
      return new Response(JSON.stringify({ cards: [1] }), { status: 200, headers: { "content-type": "application/json", "set-cookie": "a=b" } });
    }) as unknown as typeof fetch;
    const res = await appWith(fetchImpl).request("/api/v1/tianmo/brainstorm/cards?limit=2", {
      headers: { authorization: "Bearer t", "x-skoob-user": "1", cookie: "secret=1" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cards: [1] });
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("云端首次验证令牌偶发 503：读请求重试一次", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => (++calls === 1 ? new Response("{}", { status: 503 }) : new Response('{"ok":1}', { status: 200 }))) as unknown as typeof fetch;
    const res = await appWith(fetchImpl).request("/api/v1/agent-prototypes");
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("云端连不上：给出说明，不影响本机内容", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    const res = await appWith(fetchImpl).request("/api/v1/genres");
    expect(res.status).toBe(503);
    expect((await res.json() as { error: { code: string } }).error.code).toBe("CLOUD_UNAVAILABLE");
  });

  it("平台资产封面：本机有就用本机的，没有才去云端", async () => {
    const fetchImpl = vi.fn(async () => new Response("cloud-cover", { status: 200 })) as unknown as typeof fetch;
    const app = appWith(fetchImpl, path => path.endsWith("/1") ? new Response("local-cover") : path.endsWith("/2") ? new Response("nope", { status: 404 }) : null);
    expect(await (await app.request("/api/v1/covers/file/asset/1")).text()).toBe("local-cover");
    expect(await (await app.request("/api/v1/covers/file/asset/2")).text()).toBe("cloud-cover");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

});

describe("本地首次认人", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("先入库用户、再定模型、最后挑钥匙；同一用户只做一次", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: { id: 7, email: "a@b", avatar_url: "u" } }), { status: 200 })));
    const order: string[] = [];
    const bootstrap = createLocalLoginBootstrap({
      sub2apiUrl: async () => "https://gw.test/",
      syncUser: async user => { order.push(`user:${String(user.id)}:${String(user.avatar)}`); },
      syncModel: async () => { order.push("model"); },
      syncKeys: async input => { order.push(`keys:${input.sub2apiUrl}`); },
    });
    await bootstrap("tok", "7");
    await bootstrap("tok", "7");
    expect(order).toEqual(["user:7:u", "model", "keys:https://gw.test"]);
  });

  it("中转站返回的不是这个人：不入库", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: { id: 8 } }), { status: 200 })));
    const syncUser = vi.fn();
    const bootstrap = createLocalLoginBootstrap({ sub2apiUrl: async () => "https://gw.test", syncUser, syncKeys: vi.fn() });
    await expect(bootstrap("tok", "7")).rejects.toThrow();
    expect(syncUser).not.toHaveBeenCalled();
  });
});

describe("模型选择从云端同步", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("本机没选过、云端用的是中转站：照搬", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ service: "gaotk", defaultModel: "gemini-3.8-flash" }))));
    const save = vi.fn(async () => undefined);
    await syncModelSelectionFromCloud({ userId: "1", accessToken: "t", origin: CLOUD, read: async () => ({ serviceKey: null, defaultModel: null }), save });
    expect(save).toHaveBeenCalledWith("1", { serviceKey: "gaotk", defaultModel: "gemini-3.8-flash" });
  });

  it("本机已选过不覆盖；云端用的是他手填的外部 Key 也不照搬（Key 不出云端）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ service: "custom:deepseek", defaultModel: "deepseek-flash" }))));
    const save = vi.fn(async () => undefined);
    await syncModelSelectionFromCloud({ userId: "1", accessToken: "t", origin: CLOUD, read: async () => ({ serviceKey: "gaotk", defaultModel: "x" }), save });
    await syncModelSelectionFromCloud({ userId: "1", accessToken: "t", origin: CLOUD, read: async () => ({ serviceKey: null, defaultModel: null }), save });
    expect(save).not.toHaveBeenCalled();
  });
});
