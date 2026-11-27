import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { isCloudRoute, isLocalFirstFallback, localCloudProxy } from "./local-cloud-proxy.js";

describe("local-cloud-proxy 路由判定", () => {
  it("桌面 OAuth 只转发轮询 GET 和交换 POST，cookie 路由仍直连云端", () => {
    expect(isCloudRoute("/api/v1/account/oauth/desktop-poll", "GET")).toBe(true);
    expect(isCloudRoute("/api/v1/account/oauth/exchange", "POST")).toBe(true);
    expect(isCloudRoute("/api/v1/account/oauth/exchange", "GET")).toBe(false);
    expect(isCloudRoute("/api/v1/account/oauth/desktop-poll", "POST")).toBe(false);
    expect(isCloudRoute("/api/v1/account/oauth/start", "GET")).toBe(false);
    expect(isCloudRoute("/api/v1/account/oauth/callback", "GET")).toBe(false);
  });
  it("知识图谱概览只走当前实例", () => {
    expect(isCloudRoute("/api/v1/knowledge-graph/cloud-overview", "GET")).toBe(false);
    expect(isCloudRoute("/api/v1/knowledge-graph/overview", "GET")).toBe(false);
  });

  it("单书图只查本机，平台资产封面仍支持回退", () => {
    expect(isLocalFirstFallback("/api/v1/tianyan/graph/data/cloud:abc", "GET")).toBe(false);
    expect(isLocalFirstFallback("/api/v1/tianyan/graph/data/some-slug", "POST")).toBe(false);
    expect(isLocalFirstFallback("/api/v1/tianmo/hotboards", "GET")).toBe(false);
    expect(isCloudRoute("/api/v1/tianyan/graph/data/some-slug", "GET")).toBe(false);
    expect(isLocalFirstFallback("/api/v1/covers/file/asset/42", "GET")).toBe(true);
  });

  it("桌面授权登录两个端点转云端；其余账号端点仍读本地", () => {
    // P0 密钥封堵：登录交换搬到云端后，这两个无 cookie 依赖的 JSON 端点经本机代理转云端
    expect(isCloudRoute("/api/v1/account/oauth/desktop-poll", "GET")).toBe(true);
    expect(isCloudRoute("/api/v1/account/oauth/exchange", "POST")).toBe(true);
    // start/callback 带 302 + set-cookie，必须客户端直连云端；会员/会话数据留在本地
    for (const path of ["/api/v1/account/status", "/api/v1/account/membership", "/api/v1/account/logout",
      "/api/v1/account/oauth/start", "/api/v1/account/oauth/callback", "/api/v1/account/login"]) {
      expect(isCloudRoute(path, "GET")).toBe(false);
      expect(isCloudRoute(path, "POST")).toBe(false);
    }
  });
});

describe("localCloudProxy 中间件", () => {
  it("交换先验证本机来源，再用云端来源转发；不转发 cookie 或 secret", async () => {
    const calls: RequestInit[] = [];
    const app = new Hono();
    app.use("*", localCloudProxy({ origin: () => "https://cloud.example", fetch: (async (_url, init) => {
      calls.push(init!);
      return Response.json({ token: "qa-only", userId: "7" }, { headers: { "set-cookie": "cloud-only=1" } });
    }) as typeof fetch }));
    const exchange = (origin?: string) => app.request("http://127.0.0.1:9368/api/v1/account/oauth/exchange", {
      method: "POST", headers: { "content-type": "application/json", ...(origin ? { origin } : {}), cookie: "local=1" },
      body: JSON.stringify({ code: "handoff", verifier: "browser-proof" }),
    });
    expect((await exchange("https://evil.example")).status).toBe(403);
    expect((await exchange()).status).toBe(403);
    expect(calls).toHaveLength(0);
    const response = await exchange("http://127.0.0.1:9368");
    expect(response.status).toBe(200);
    expect(response.headers.has("set-cookie")).toBe(false);
    const headers = new Headers(calls[0]!.headers);
    expect(headers.get("origin")).toBe("https://cloud.example");
    expect(headers.has("cookie")).toBe(false);
    expect(new TextDecoder().decode(calls[0]!.body as ArrayBuffer)).toBe(JSON.stringify({ code: "handoff", verifier: "browser-proof" }));
  });
  function harness(upstreamResponses: Map<string, Response>) {
    const upstreamUrls: string[] = [];
    const fetchMock = (async (url: string | URL) => {
      const key = String(url);
      upstreamUrls.push(key);
      return upstreamResponses.get(key) ?? new Response("{}", { status: 404 });
    }) as typeof fetch;
    const app = new Hono();
    app.use("/api/v1/*", localCloudProxy({ origin: () => "https://cloud.example", fetch: fetchMock }));
    app.get("/api/v1/knowledge-graph/overview", c => c.json({ source: "local", nodes: [] }));
    app.get("/api/v1/tianyan/graph/data/:id", c => c.req.param("id").startsWith("cloud:")
      ? c.json({ error: { code: "NOT_FOUND" } }, 404)
      : c.json({ source: "local", id: c.req.param("id") }));
    return { app, upstreamUrls };
  }

  it("旧的 cloud-overview 入口不发云端请求", async () => {
    const { app, upstreamUrls } = harness(new Map([
      ["https://cloud.example/api/v1/knowledge-graph/overview", Response.json({ source: "cloud", nodes: [{ id: "general-x" }] })],
    ]));
    const res = await app.request("/api/v1/knowledge-graph/cloud-overview", { headers: { authorization: "Bearer tok" } });
    expect(res.status).toBe(404);
    expect(upstreamUrls).toEqual([]);
  });

  it("本机概览直连本地，不碰云端", async () => {
    const { app, upstreamUrls } = harness(new Map());
    const res = await app.request("/api/v1/knowledge-graph/overview");
    expect(await res.json()).toEqual({ source: "local", nodes: [] });
    expect(upstreamUrls).toEqual([]);
  });

  it("本机的单书图与 404 都保留本机响应", async () => {
    const { app, upstreamUrls } = harness(new Map([
      ["https://cloud.example/api/v1/tianyan/graph/data/cloud:abc", Response.json({ source: "cloud", nodes: [], edges: [] })],
    ]));
    const cloudRes = await app.request("/api/v1/tianyan/graph/data/cloud:abc");
    expect(cloudRes.status).toBe(404);
    expect(await cloudRes.json()).toEqual({ error: { code: "NOT_FOUND" } });
    const localRes = await app.request("/api/v1/tianyan/graph/data/my-book");
    expect(await localRes.json()).toEqual({ source: "local", id: "my-book" });
    expect(upstreamUrls).toEqual([]);
  });

  it("桌面轮询经代理从云端领交接码，等待态原样返回", async () => {
    const seen: Array<{ url: string; headers: Headers }> = [];
    const fetchMock = (async (url: string | URL, init?: RequestInit) => {
      seen.push({ url: String(url), headers: new Headers(init?.headers) });
      return Response.json({ waiting: true });
    }) as typeof fetch;
    const app = new Hono();
    app.use("/api/v1/*", localCloudProxy({ origin: () => "https://skoob.cc", fetch: fetchMock }));
    app.all("/api/v1/*", c => c.json({ from: "local" }));
    const challenge = "a".repeat(64);
    const res = await app.request(`/api/v1/account/oauth/desktop-poll?challenge=${challenge}`);
    expect(await res.json()).toEqual({ waiting: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`https://skoob.cc/api/v1/account/oauth/desktop-poll?challenge=${challenge}`);
  });

  it("桌面 exchange 经代理转云端：注入云端 Origin 过白名单，不携带登录态", async () => {
    const seen: Array<{ url: string; headers: Headers; body: string }> = [];
    const fetchMock = (async (url: string | URL, init?: RequestInit) => {
      seen.push({
        url: String(url), headers: new Headers(init?.headers),
        body: init?.body instanceof ArrayBuffer ? new TextDecoder().decode(init.body) : "",
      });
      return Response.json({ token: "t", userId: "1" });
    }) as typeof fetch;
    const app = new Hono();
    app.use("/api/v1/*", localCloudProxy({ origin: () => "https://skoob.cc", fetch: fetchMock }));
    app.all("/api/v1/*", c => c.json({ from: "local" }));
    const res = await app.request("/api/v1/account/oauth/exchange", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: "Bearer stale-token", "x-skoob-user": "9",
        origin: "http://127.0.0.1:9002",
      },
      body: JSON.stringify({ code: "handoff-code", verifier: "browser-verifier" }),
    });
    expect(await res.json()).toEqual({ token: "t", userId: "1" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://skoob.cc/api/v1/account/oauth/exchange");
    expect(seen[0]!.body).toContain("handoff-code");
    // 云端 frontendOrigins 只认 own origin（skoob.cc 必过）：桌面 webview 的 127.0.0.1 不在白名单
    expect(seen[0]!.headers.get("origin")).toBe("https://skoob.cc");
    // 登录交换只认一次性交接码 + verifier，不借用任何登录凭证
    expect(seen[0]!.headers.get("authorization")).toBeNull();
    expect(seen[0]!.headers.get("x-skoob-user")).toBeNull();
  });
});
