/**
 * 身份校验：token 必须真的属于请求声称的那个人。
 *
 * 这个用例守的是一个**已经补上的洞**：从前 `identityOf` 只看两个头是不是非空，
 * 于是"我自称是 222，随便带一个非空 Bearer"就被当成 222 放行了——门禁拦得住
 * 没登录的人，拦不住冒充别人的人。
 *
 * 所以这里测的不是"能不能登录"，而是"能不能变成别人"。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStudioServer } from "./server.js";
import { __resetRuntimeContext } from "./runtime-context.js";
import { Hono } from "hono";
import { identityOf, installSub2apiResolver, sseIdentityOf, clearLoginSession } from "./auth-context.js";

/** 爱丽丝的 token —— 官网会认它，换出来的 userId 是 111。 */
const ALICE_TOKEN = "token-of-alice";
const ALICE_ID = "111";
/** 鲍勃的 id：爱丽丝知道它，但不该能变成他。 */
const BOB_ID = "222";

const projectConfig = {
  // version 是 zod 的 literal 校验项，缺了会 PROJECT_CONFIG_INVALID（500）——
  // 那样"不是 401"的断言会被 500 蒙混过关，用例等于白测。
  version: "0.1.0",
  name: "auth-verify-test",
  language: "zh",
  llm: {
    provider: "openai",
    service: "custom",
    configSource: "env",
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-test",
    model: "gpt-5.4",
    temperature: 0.7,
    stream: false,
    apiFormat: "chat",
    thinkingBudget: 0,
  },
  daemon: {
    schedule: { radarCron: "0 */6 * * *", writeCron: "*/15 * * * *" },
    maxConcurrentBooks: 1, chaptersPerCycle: 1, retryDelayMs: 30000, cooldownAfterChapterMs: 0, maxChaptersPerDay: 50,
  },
  modelOverrides: {},
  notify: [],
} as const;

/**
 * 假的 sub2api：只认爱丽丝那一个 token，其余一律 401。
 *
 * 用真实 http server 而不是 mock fetch，是为了连 URL 拼装、超时、非 2xx 分支
 * 一起验到——mock fetch 很容易只测到最顺利的那条路。
 */
let verifyCalls = 0;
let revokedAlice = false;
let verifyStatus = 200;
let verifyDelayMs = 0;
function startFakeSub2api(): Promise<{ server: Server; base: string }> {
  const server = createServer(async (req, res) => {
    if (req.url?.startsWith("/api/v1/auth/me")) {
      verifyCalls += 1;
      if (verifyDelayMs) await new Promise(resolve => setTimeout(resolve, verifyDelayMs));
      if (verifyStatus !== 200) { res.writeHead(verifyStatus); res.end(); return; }
      const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/iu, "").trim();
      if (token === ALICE_TOKEN && !revokedAlice) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: Number(ALICE_ID), email: "alice@example.com", username: "alice" } }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "INVALID_TOKEN" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

describe("身份归属校验", () => {
  let fake: { server: Server; base: string } | null = null;
  let root = "";
  const savedVitest = process.env.VITEST;
  const savedSub2api = process.env.SKOOB_SUB2API_URL;

  beforeAll(async () => {
    fake = await startFakeSub2api();
    process.env.SKOOB_SUB2API_URL = fake.base;
    // 严格模式在测试进程里默认是关的（用例不该联网），这里要验的正是严格模式，
    // 所以显式摘掉 VITEST 标记。
    delete process.env.VITEST;
  });

  afterAll(async () => {
    if (savedVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = savedVitest;
    if (savedSub2api === undefined) delete process.env.SKOOB_SUB2API_URL;
    else process.env.SKOOB_SUB2API_URL = savedSub2api;
    await new Promise<void>((resolve) => fake?.server.close(() => resolve()));
  });

  beforeEach(async () => {
    revokedAlice = false; verifyStatus = 200; verifyDelayMs = 0;
    __resetRuntimeContext();
    root = await mkdtemp(join(tmpdir(), "skoob-auth-verify-"));
    await mkdir(join(root, ".skoob"), { recursive: true });
    await writeFile(join(root, "skoob.json"), JSON.stringify(projectConfig), "utf-8");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  /**
   * 发一个带身份的业务请求。
   *
   * 默认探 **闸内**端点（/services/:service/secret 在登录闸后面，401 由闸门
   * 给出，不触达处理器）；`/project` 已作为创作首页的匿名白名单公开，
   * 不再适合当「被拒」的探针——正例（放行）仍走它，因为它不依赖数据库。
   */
  const requestAs = (
    app: ReturnType<typeof createStudioServer>,
    userId: string,
    token: string,
    path = "/api/v1/services/deepseek/secret",
  ) =>
    app.request(`http://localhost${path}`, {
      headers: { Authorization: `Bearer ${token}`, "X-Skoob-User": userId },
    });

  it("mounts MCP with mandatory identity even when the ordinary API login gate is disabled", async () => {
    const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: false });
    const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "studio-mcp-test", version: "1.0.0" } } });
    const headers = { Authorization: `Bearer ${ALICE_TOKEN}`, "X-Skoob-User": ALICE_ID, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    const anonymous = await app.request("/mcp", { method: "POST", body: initialize });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("Cache-Control")).toContain("no-store");
    const authorized = await app.request("/mcp", { method: "POST", headers, body: initialize });
    expect(authorized.status).toBe(200);
    expect(await authorized.json()).toMatchObject({ result: { serverInfo: { name: "skoob" } } });
    expect((await app.request("/mcp", { method: "POST", headers: { ...headers, "X-Skoob-User": BOB_ID }, body: initialize })).status).toBe(401);
    const preflight = await app.request("/mcp", { method: "OPTIONS", headers: { Origin: "http://localhost:9002", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "MCP-Protocol-Version,Authorization,X-Skoob-User" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("MCP-Protocol-Version");
  });

  it("shares one cold identity verification across concurrent page requests", async () => {
    installSub2apiResolver(async () => fake!.base); verifyCalls = 0;
    const app = new Hono();
    app.get("/identity", async c => {
      const identity = await identityOf(c);
      return c.json({ loggedIn: identity.loggedIn, userId: identity.userId });
    });
    const results = await Promise.all(Array.from({ length: 3 }, () => requestAs(app as never, ALICE_ID, ALICE_TOKEN, "/identity")));
    for (const response of results) expect(await response.json()).toEqual({ loggedIn: true, userId: ALICE_ID });
    expect(verifyCalls).toBe(1);
  });

  it("verifies only once within one API request", async () => {
    installSub2apiResolver(async () => fake!.base); verifyCalls = 0;
    const app = new Hono();
    app.get("/identity", async c => {
      const first = await identityOf(c);
      const second = await identityOf(c);
      return c.json({ same: first === second });
    });
    const response = await requestAs(app as never, ALICE_ID, ALICE_TOKEN, "/identity");
    await expect(response.json()).resolves.toEqual({ same: true });
    expect(verifyCalls).toBe(1);
  });

  it("accepts a valid cold login taking over two seconds and caches subsequent requests", async () => {
    installSub2apiResolver(async () => fake!.base); verifyCalls = 0; verifyDelayMs = 2500;
    const app = new Hono();
    app.get("/identity", async c => c.json({ loggedIn: (await identityOf(c)).loggedIn }));
    for (let i = 0; i < 2; i += 1) {
      const response = await requestAs(app as never, ALICE_ID, ALICE_TOKEN, "/identity");
      await expect(response.json()).resolves.toEqual({ loggedIn: true });
    }
    expect(verifyCalls).toBe(1);
  });

  it("serves repeat requests from the login-session cache until logout clears it", async () => {
    // 治理 2026-10-06 老板拍板：授权登录后 token→身份长期缓存，平时请求不再
    // 逐次打中转站（单用户 10s 延迟事故的主因）；退出登录清缓存才重新验证。
    installSub2apiResolver(async () => fake!.base); verifyCalls = 0;
    const app = new Hono();
    app.get("/identity", async c => c.json({ loggedIn: (await identityOf(c)).loggedIn }));
    expect((await requestAs(app as never, ALICE_ID, ALICE_TOKEN, "/identity")).status).toBe(200);
    // 上游吊销了 token：登录会话缓存仍然有效——不再逐请求回上游核实。
    revokedAlice = true;
    expect((await requestAs(app as never, ALICE_ID, ALICE_TOKEN, "/identity")).json()).resolves.toEqual({ loggedIn: true });
    expect(verifyCalls).toBe(1);
    // 退出登录清掉会话缓存 → 下一次请求重新验证 → 上游已吊销 → 拒绝。
    clearLoginSession(ALICE_TOKEN);
    const denied = await requestAs(app as never, ALICE_ID, ALICE_TOKEN, "/identity");
    await expect(denied.json()).resolves.toEqual({ loggedIn: false });
    expect(verifyCalls).toBe(2);
  });

  it("serves live SSE fresh checks from the cached login session", async () => {
    installSub2apiResolver(async () => fake!.base); verifyCalls = 0;
    const app = new Hono();
    app.get("/identity", async c => {
      const first = await sseIdentityOf(c);
      const fresh = await sseIdentityOf(c, true);
      return c.json({ first: first.loggedIn, fresh: fresh.loggedIn });
    });
    const response = await requestAs(app as never, ALICE_ID, ALICE_TOKEN, "/identity");
    await expect(response.json()).resolves.toEqual({ first: true, fresh: true });
    expect(verifyCalls).toBe(1);
  });

  it("recovers after a cold upstream failure and verifies again after server recreation", async () => {
    verifyCalls = 0;
    const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: true });
    verifyStatus = 503;
    expect((await requestAs(app, ALICE_ID, ALICE_TOKEN, "/api/v1/project")).status).toBe(503);
    verifyStatus = 200;
    expect((await requestAs(app, ALICE_ID, ALICE_TOKEN, "/api/v1/project")).status).toBe(200);
    const restarted = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: true });
    expect((await requestAs(restarted, ALICE_ID, ALICE_TOKEN, "/api/v1/project")).status).toBe(200);
    expect(verifyCalls).toBe(3);
  });

  it("拿着自己的 token、声称自己 —— 放行", async () => {
    const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: true });
    const res = await requestAs(app, ALICE_ID, ALICE_TOKEN, "/api/v1/project");
    // 明确要 200：写成 not.toBe(401) 的话，配置加载失败之类的 500 也会蒙混过关。
    expect(res.status).toBe(200);
  });

  it("拿着自己的 token、声称是别人 —— 拒绝（这是补上的那个洞）", async () => {
    const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: true });
    const res = await requestAs(app, BOB_ID, ALICE_TOKEN);
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: { code: "LOGIN_REQUIRED" } });
  });

  it("token 无效（官网不认）—— 即便声称自己也不放行", async () => {
    const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: true });
    const res = await requestAs(app, ALICE_ID, "some-bogus-token");
    expect(res.status).toBe(401);
  });

  it("匿名状态可读，无效 bearer 状态返回 401 以触发重新登录", async () => {
    const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: true });
    const anon = await app.request("http://localhost/api/v1/account/status");
    expect(anon.status).toBe(200);
    await expect(anon.json()).resolves.toMatchObject({ loggedIn: false });
    const invalid = await requestAs(app, ALICE_ID, "expired-token", "/api/v1/account/status");
    expect(invalid.status).toBe(401);
  });

  it("官网不可达 —— 不放行（宁可挡住，也不退回「只信请求头」）", async () => {
    const prev = process.env.SKOOB_SUB2API_URL;
    process.env.SKOOB_SUB2API_URL = "http://127.0.0.1:1"; // 必然连不上
    try {
      // 重建 server 即可让地址缓存失效（createStudioServer 会重装解析器）。
      const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: true });
      // 用另一把 token 验证上游故障分支。
      const res = await requestAs(app, ALICE_ID, `${ALICE_TOKEN}-fresh`);
      expect(res.status).toBe(503);
    } finally {
      if (prev === undefined) delete process.env.SKOOB_SUB2API_URL;
      else process.env.SKOOB_SUB2API_URL = prev;
    }
  });
});
