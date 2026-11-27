/**
 * 「模型与密钥」接口的四条底线：
 *   1. 匿名一律 401 —— 凭证接口没有「本机就是我」这回事；
 *   2. 任何读接口都不回明文（唯一例外：会员代开的那一刻，因为上游刚生成它，
 *      用户需要能复制去外部用）；
 *   3. 平台代开只对会员开放，非会员得到的是「你也可以填自己的 Key」而不是
 *      一句冷冰冰的 403；
 *   4. 上游开出来了但本地存不下 → **回滚上游**。不回滚就会在中转站留下一把
 *      没人管的钥匙，用户还看不见它。
 *
 * 需要 SKOOB_DATABASE_URL；缺了整体跳过。
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import { Hono } from "hono";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { syncUserFromSub2api, listUserCredentials, putUserCredential } from "@skoob/core/db";
import { registerCredentialRoutes } from "./credential-routes.js";
import { identityMiddleware } from "./auth-context.js";
import { NO_MODEL_PROBE } from "./model-config-write.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

const AUTH = { Authorization: "Bearer tok-user-1", "X-Skoob-User": "1" };
const JSON_AUTH = { ...AUTH, "Content-Type": "application/json" };

const issueMock = vi.fn();
const listGatewayMock = vi.fn();
const revokeMock = vi.fn();
vi.mock("./sub2api-keys.js", () => ({
  issuePlatformKey: (...args: unknown[]) => issueMock(...args),
  revokePlatformKey: (...args: unknown[]) => revokeMock(...args),
  listGatewayKeys: (...args: unknown[]) => listGatewayMock(...args),
}));

/* 让落库按需失败——用来验证「上游开出来了但本地存不下」那条回滚路径。 */
let failWrite = false;
vi.mock("@skoob/core/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@skoob/core/db")>();
  return {
    ...actual,
    putUserCredential: (...args: Parameters<typeof actual.putUserCredential>) =>
      failWrite ? Promise.reject(new Error("落库炸了")) : actual.putUserCredential(...args),
  };
});

let isMember = true;

function makeApp(): Hono {
  const app = new Hono();
  app.use("/api/v1/*", identityMiddleware);
  registerCredentialRoutes(app, {
    sub2apiUrl: async () => "https://gateway.example",
    isMember: async () => isMember,
    // 单测不打网络：这里当作「查不到清单」，于是不做模型归属校验。
    modelProbe: NO_MODEL_PROBE,
  });
  return app;
}

beforeAll(async () => {
  if (!hasCatalogDatabase) return;
  process.env.SKOOB_SECRET_KEY = Buffer.alloc(32, 3).toString("base64");
  pg = await createPgCatalogSchema("cred-routes");
}, 60_000);

beforeEach(async () => {
  if (!hasCatalogDatabase) return;
  await pg.truncateAll();
  await syncUserFromSub2api({ id: 1, email: "a@example.com", username: "a", role: "user" });
  isMember = true;
  failWrite = false;
  issueMock.mockReset();
  revokeMock.mockReset();
  listGatewayMock.mockReset();
  listGatewayMock.mockResolvedValue([]);
});

afterAll(async () => { if (pg) await pg.cleanup(); });

describeDb("凭证接口", () => {
  it("已接入的引导摘要只读本地，主动刷新才查询远程密钥", async () => {
    await putUserCredential({ userId: "1", serviceKey: "gaotk", apiKey: "sk-private-connected" });
    listGatewayMock.mockRejectedValue(new Error("gateway unavailable"));
    const app = makeApp();
    const response = await app.request("http://x/api/v1/account/access-gate", { headers: AUTH });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toMatchObject({ loggedIn: true, hasKey: true, keys: [] });
    expect(listGatewayMock).not.toHaveBeenCalled();
    const refreshed = await app.request("http://x/api/v1/account/access-gate?refresh=1", { headers: AUTH });
    expect(refreshed.status).toBe(502);
    expect(listGatewayMock).toHaveBeenCalledTimes(1);
  });

  it("未接入的用户仍查询可选密钥且远程失败不伪造匿名", async () => {
    listGatewayMock.mockRejectedValue(new Error("gateway unavailable"));
    const response = await makeApp().request("http://x/api/v1/account/access-gate?refresh=1", { headers: AUTH });
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ error: "GATEWAY_UNAVAILABLE" });
  });

  it("匿名一律 401 —— 读、写、代开、删都不放行", async () => {
    const app = makeApp();
    const anon = [
      app.request("http://x/api/v1/account/credentials"),
      app.request("http://x/api/v1/account/credentials/deepseek", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: "sk-x" }),
      }),
      app.request("http://x/api/v1/account/credentials/issue", { method: "POST" }),
      app.request("http://x/api/v1/account/credentials/deepseek", { method: "DELETE" }),
      app.request("http://x/api/v1/account/models"),
    ];
    for (const res of await Promise.all(anon)) expect(res.status).toBe(401);
  });

  it("中转站列表保留分组名称供用户选择，仍只返回 Key 尾号", async () => {
    await putUserCredential({ userId: "1", serviceKey: "gaotk", apiKey: "sk-private-1ef5" });
    listGatewayMock.mockResolvedValue([{ id: "137", name: "skoob", apiKey: "sk-private-1ef5", status: "active", groupId: 12, groupName: "焚诀·启笔·月卡", quota: 0, quotaUsed: 0, expiresAt: null, lastUsedAt: null }]);
    const response = await makeApp().request("http://x/api/v1/account/credentials/gateway", { headers: AUTH });
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ keys: [{ id: "137", last4: "1ef5", selected: true, groupName: "焚诀·启笔·月卡" }] });
    expect(text).not.toContain("sk-private");
    expect(issueMock).not.toHaveBeenCalled();
  });

  it("BYOK：填自己的 key，列表只回后四位", async () => {
    const app = makeApp();
    const put = await app.request("http://x/api/v1/account/credentials/deepseek", {
      method: "PUT", headers: JSON_AUTH,
      body: JSON.stringify({ apiKey: "sk-live-abcdefgh1234", label: "我的" }),
    });
    expect(put.status).toBe(200);

    const list = await app.request("http://x/api/v1/account/credentials", { headers: AUTH });
    const body = await list.text();
    expect(JSON.parse(body).credentials).toMatchObject([
      { serviceKey: "deepseek", last4: "1234", source: "byok", label: "我的" },
    ]);
    // 整个响应体里不该出现明文的任何一段
    expect(body).not.toContain("sk-live-abcdefgh1234");
    expect(body).not.toContain("abcdefgh");
  });

  it("非会员要求代开：403，且话说清楚还能自己填", async () => {
    isMember = false;
    const app = makeApp();
    const res = await app.request("http://x/api/v1/account/credentials/issue", {
      method: "POST", headers: JSON_AUTH, body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    const json = await res.json() as { error: string; message: string };
    expect(json.error).toBe("MEMBER_ONLY");
    expect(json.message).toContain("自己的 Key");
    expect(issueMock).not.toHaveBeenCalled();
  });

  it("会员代开：用**他自己的 token** 去开，明文只回这一次", async () => {
    issueMock.mockResolvedValue({
      id: "up-1", name: "焚决", apiKey: "sk-issued-99887766", status: "active", groupId: null,
      quota: 0, quotaUsed: 0, expiresAt: null, lastUsedAt: null,
    });
    const app = makeApp();
    const res = await app.request("http://x/api/v1/account/credentials/issue", {
      method: "POST", headers: JSON_AUTH, body: JSON.stringify({ serviceKey: "gaotk" }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true, apiKey: "sk-issued-99887766", showOnce: true,
      credential: { serviceKey: "gaotk", source: "platform", upstreamId: "up-1", last4: "7766" },
    });
    // 管理员 token 代建是全站级风险，这里必须是用户自己的
    expect(issueMock).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "tok-user-1" }));

    // 之后再读就只有后四位了
    const list = await app.request("http://x/api/v1/account/credentials", { headers: AUTH });
    expect(await list.text()).not.toContain("sk-issued-99887766");
  });

  it("上游开出来了但本地存不下 → 回滚上游，不留没人管的钥匙", async () => {
    issueMock.mockResolvedValue({
      id: "up-9", name: "x", apiKey: "sk-issued-1", status: "active", groupId: null,
      quota: 0, quotaUsed: 0, expiresAt: null, lastUsedAt: null,
    });
    revokeMock.mockResolvedValue(true);
    failWrite = true;

    const app = makeApp();
    const res = await app.request("http://x/api/v1/account/credentials/issue", {
      method: "POST", headers: JSON_AUTH, body: JSON.stringify({ serviceKey: "gaotk" }),
    });

    expect(res.status).toBe(500);
    const json = await res.json() as { message: string };
    expect(json.message).toContain("已在中转站撤销");
    expect(revokeMock).toHaveBeenCalledWith(expect.objectContaining({ upstreamId: "up-9" }));
    expect(await listUserCredentials("1")).toEqual([]);
  });

  it("没配 SKOOB_SECRET_KEY：直接拒，连上游都不打（不生成一把存不下的 key）", async () => {
    const saved = process.env.SKOOB_SECRET_KEY;
    process.env.SKOOB_SECRET_KEY = "";
    try {
      const app = makeApp();
      const res = await app.request("http://x/api/v1/account/credentials/issue", {
        method: "POST", headers: JSON_AUTH, body: JSON.stringify({ serviceKey: "gaotk" }),
      });
      expect(res.status).toBe(503);
      expect(issueMock).not.toHaveBeenCalled();
    } finally {
      process.env.SKOOB_SECRET_KEY = saved;
    }
  });

  it("删平台代开的 key：本地吊销 + 上游一并作废", async () => {
    issueMock.mockResolvedValue({
      id: "up-7", name: "x", apiKey: "sk-issued-4321", status: "active", groupId: null,
      quota: 0, quotaUsed: 0, expiresAt: null, lastUsedAt: null,
    });
    revokeMock.mockResolvedValue(true);
    const app = makeApp();
    await app.request("http://x/api/v1/account/credentials/issue", {
      method: "POST", headers: JSON_AUTH, body: JSON.stringify({ serviceKey: "gaotk" }),
    });

    const del = await app.request("http://x/api/v1/account/credentials/gaotk", {
      method: "DELETE", headers: AUTH,
    });
    expect(del.status).toBe(200);
    await expect(del.json()).resolves.toMatchObject({ ok: true, upstreamRevoked: true });
    expect(revokeMock).toHaveBeenCalledWith(expect.objectContaining({ upstreamId: "up-7" }));
    expect(await listUserCredentials("1")).toEqual([]);
  });

  it("BYOK 的 key 不去打上游 —— 那把不是我们开的", async () => {
    const app = makeApp();
    await app.request("http://x/api/v1/account/credentials/deepseek", {
      method: "PUT", headers: JSON_AUTH, body: JSON.stringify({ apiKey: "sk-mine-0000" }),
    });
    const del = await app.request("http://x/api/v1/account/credentials/deepseek", {
      method: "DELETE", headers: AUTH,
    });
    expect(del.status).toBe(200);
    expect(revokeMock).not.toHaveBeenCalled();
  });
});

describeDb("模型选择接口", () => {
  it("局部更新：只改批量模型不清空 overrides", async () => {
    const app = makeApp();
    await app.request("http://x/api/v1/account/models", {
      method: "PUT", headers: JSON_AUTH,
      body: JSON.stringify({ serviceKey: "deepseek", overrides: { "deai-scorer": "pro" } }),
    });
    await app.request("http://x/api/v1/account/models", {
      method: "PUT", headers: JSON_AUTH, body: JSON.stringify({ bulkModel: "flash" }),
    });
    const res = await app.request("http://x/api/v1/account/models", { headers: AUTH });
    await expect(res.json()).resolves.toMatchObject({
      config: { serviceKey: "deepseek", bulkModel: "flash", overrides: { "deai-scorer": "pro" } },
    });
  });
});
