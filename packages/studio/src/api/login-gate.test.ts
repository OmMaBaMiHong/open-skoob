/**
 * 登录闸门：未登录时 /api/v1/* 一律 401 LOGIN_REQUIRED，账号端点与 CORS 预检放行，
 * 登录（请求头带 Bearer token + X-Skoob-User）后放行。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStudioServer } from "./server.js";
import { __resetRuntimeContext } from "./runtime-context.js";

const projectConfig = {
  version: "0.1.0",
  name: "gate-test",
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

describe("login gate", () => {
  let root = "";
  beforeEach(async () => {
    // 运行时上下文是进程级单例（按第一次的 root 建），每个用例换 root 必须重置。
    __resetRuntimeContext();
    root = await mkdtemp(join(tmpdir(), "skoob-gate-"));
    await mkdir(join(root, ".skoob"), { recursive: true });
    await writeFile(join(root, "skoob.json"), JSON.stringify(projectConfig), "utf-8");
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("未登录：业务端点 401 LOGIN_REQUIRED，账号端点放行，预检放行", async () => {
    const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: true });
    // /project、/skills 等已作为创作首页匿名白名单公开；「被拦」的探针换成闸内业务端点。
    const blocked = await app.request("http://localhost/api/v1/deconstructions");
    expect(blocked.status).toBe(401);
    await expect(blocked.json()).resolves.toMatchObject({ error: { code: "LOGIN_REQUIRED" } });

    const secret = await app.request("http://localhost/api/v1/services/deepseek/secret");
    expect(secret.status).toBe(401);

    const status = await app.request("http://localhost/api/v1/account/status");
    expect(status.status).toBe(200);
    await expect(status.json()).resolves.toMatchObject({ loggedIn: false });

    const preflight = await app.request("http://localhost/api/v1/project", { method: "OPTIONS", headers: { Origin: "http://localhost:9002" } });
    expect(preflight.status).not.toBe(401);
  });

  /*
   * 身份由**请求头**带来，不再是「这台机器登录了谁」。
   * 老写法是往 .skoob/client-auth.json 写一个登录态——那正是单用户假设的根：
   * 一个后端只有一个当前用户，两个浏览器就会串。
   */
  const loggedIn = { Authorization: "Bearer tok", "X-Skoob-User": "1" };

  it("已登录：放行", async () => {
    const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: true });
    const res = await app.request("http://localhost/api/v1/account/status", { headers: loggedIn });
    await expect(res.json()).resolves.toMatchObject({ loggedIn: true });
    const project = await app.request("http://localhost/api/v1/project", { headers: loggedIn });
    expect(project.status).not.toBe(401);
  });

  it("只带 token 不带用户 id → 仍是未登录（认不出是谁）", async () => {
    const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: true });
    // /project 已是首页匿名白名单；「认不出是谁」的探针换闸内业务端点。
    const res = await app.request("http://localhost/api/v1/deconstructions", {
      headers: { Authorization: "Bearer tok" },
    });
    expect(res.status).toBe(401);
  });

  it("磁盘上有凭证文件也不算数 —— 后端只认请求头", async () => {
    // 这条守的是回退：只要还有人往磁盘写登录态，两个浏览器就会串成一个人。
    await writeFile(join(root, ".skoob", "client-auth.json"), JSON.stringify({
      accessToken: "tok", expiresAt: Date.now() + 86_400_000, userId: "1",
    }), "utf-8");
    const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: true });
    const project = await app.request("http://localhost/api/v1/deconstructions");
    expect(project.status).toBe(401);
  });

  it("authRequired=false（vitest 默认）不拦", async () => {
    const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: false });
    const project = await app.request("http://localhost/api/v1/project");
    expect(project.status).not.toBe(401);
  });
});

/**
 * CORS 预检必须放行身份头。
 *
 * `X-Skoob-User` 是自定义头，浏览器会先发 OPTIONS 预检；`allowHeaders` 里
 * 漏了它，预检就失败，请求根本发不出去——前端只看到一句 "Failed to fetch"，
 * 看起来像后端挂了。身份改成走请求头之后，这一条漏掉等于整个前端都登不上。
 */
describe("CORS 放行身份头", () => {
  let root = "";
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "skoob-cors-")); });
  afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("预检允许 Authorization 与 X-Skoob-User", async () => {
    const app = createStudioServer(structuredClone(projectConfig) as never, root);
    const res = await app.request("http://localhost/api/v1/project", {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:9002",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization,x-skoob-user",
      },
    });
    const allowed = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    expect(allowed).toContain("authorization");
    expect(allowed).toContain("x-skoob-user");
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("通用会话上传与事件恢复放行必要头，同时保留来源白名单", async () => {
    const app = createStudioServer(structuredClone(projectConfig) as never, root, { authRequired: true });
    const requested = ["content-type", "authorization", "x-skoob-user", "x-upload-id", "x-file-name", "x-file-encoding", "last-event-id"];
    const preflight = (origin: string) => app.request("http://localhost/api/v1/general-agent/sessions/session/attachments", {
      method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": requested.join(",") },
    });
    const response = await preflight("http://localhost:9002");
    expect(response.status).toBe(204);
    const allowed = (response.headers.get("access-control-allow-headers") ?? "").toLowerCase().split(",").map(value => value.trim());
    expect(allowed).toEqual(expect.arrayContaining(requested));
    expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:9002");
    expect((await preflight("https://untrusted.invalid")).headers.get("access-control-allow-origin")).toBeNull();
  });
});
