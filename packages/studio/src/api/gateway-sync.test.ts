/** 登录对账挑钥匙：保留已选 > 能用默认模型的 > 第一把生效的。 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  credentials: [] as Array<{ serviceKey: string; upstreamId?: string }>,
  model: { defaultModel: null as string | null },
  put: vi.fn(async () => undefined),
  revoke: vi.fn(async () => undefined),
}));
const keys = vi.hoisted(() => ({ list: [] as Array<{ id: string; name: string; apiKey: string; status: string; expiresAt: null }> }));

vi.mock("@skoob/core/db", () => ({
  listUserCredentials: async () => db.credentials,
  putUserCredential: db.put,
  revokeUserCredential: db.revoke,
  readUserModelConfig: async () => db.model,
}));
vi.mock("./sub2api-keys.js", () => ({ listGatewayKeys: async () => keys.list }));

const { syncGatewayKeys } = await import("./gateway-sync.js");
const key = (id: string, status = "active") => ({ id, name: id, apiKey: `sk-${id}`, status, expiresAt: null });
const deps = (modelsOf: (apiKey: string) => Promise<string[]>) => ({ userId: "1", accessToken: "t", sub2apiUrl: "https://gw.test", modelsOf });

beforeEach(() => { db.credentials = []; db.model = { defaultModel: null }; db.put.mockClear(); db.revoke.mockClear(); });

describe("登录对账挑钥匙", () => {
  it("没选过：挑能用默认模型的那把，而不是第一把", async () => {
    keys.list = [key("free"), key("gemini"), key("deepseek")];
    db.model = { defaultModel: "gemini-3.8-flash" };
    await syncGatewayKeys(deps(async apiKey => apiKey === "sk-gemini" ? ["gemini-3.8-flash"] : ["free-model"]));
    expect(db.put).toHaveBeenCalledWith(expect.objectContaining({ upstreamId: "gemini", apiKey: "sk-gemini" }));
  });

  it("已经选过的钥匙还在：保留，不按模型改", async () => {
    keys.list = [key("free"), key("gemini")];
    db.credentials = [{ serviceKey: "gaotk", upstreamId: "free" }];
    db.model = { defaultModel: "gemini-3.8-flash" };
    const modelsOf = vi.fn(async () => ["gemini-3.8-flash"]);
    await syncGatewayKeys(deps(modelsOf));
    expect(db.put).toHaveBeenCalledWith(expect.objectContaining({ upstreamId: "free" }));
    expect(modelsOf).not.toHaveBeenCalled();
  });

  it("没有哪把能用默认模型（或查询失败）：退回第一把生效的", async () => {
    keys.list = [key("off", "disabled"), key("a"), key("b")];
    db.model = { defaultModel: "x" };
    await syncGatewayKeys(deps(async apiKey => { if (apiKey === "sk-a") throw new Error("down"); return []; }));
    expect(db.put).toHaveBeenCalledWith(expect.objectContaining({ upstreamId: "a" }));
  });

  it("一把生效的都没有：吊销本地行", async () => {
    keys.list = [key("off", "disabled")];
    await syncGatewayKeys(deps(async () => []));
    expect(db.put).not.toHaveBeenCalled();
    expect(db.revoke).toHaveBeenCalledWith("1", "gaotk");
  });
});
