import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

describe("中转站免费模型名称", () => {
  it("公开目录只补充已授权模型名称，保留精确请求 ID，付费模型不标 Free", async () => {
    const fetch = vi.fn(async (url: string) => Response.json(url.includes("kilo.ai") ? { data: [
      { id: "nvidia/nemotron:free", name: "NVIDIA: Nemotron (free)", pricing: { prompt: "0", completion: "0" } },
      { id: "ungranted/model:free", name: "Not Granted", pricing: { prompt: "0", completion: "0" } },
    ] } : { opencode: { models: {
      "deepseek-v4-flash-free": { name: "DeepSeek V4 Flash Free", cost: { input: 0, output: 0 } },
      "deepseek-v4-flash": { name: "DeepSeek V4 Flash", cost: { input: 0.14, output: 0.28 } },
    } } }));
    vi.stubGlobal("fetch", fetch);
    const { labelGatewayModels } = await import("./gateway-model-labels.js");
    const ids = ["nvidia/nemotron:free", "deepseek-v4-flash-free", "deepseek-v4-flash", "openrouter/free"];
    const models = ids.map(id => ({ id, name: id, contextWindow: 123 }));
    const result = await labelGatewayModels(models);
    expect(result.map(m => m.id)).toEqual(ids);
    expect(result.map(m => m.name)).toEqual(["NVIDIA / Nemotron · Free", "DeepSeek V4 Flash · Free", "deepseek-v4-flash", "自动选择免费模型 · Free"]);
    expect(result.every(m => m.contextWindow === 123)).toBe(true);
    await labelGatewayModels(models);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls as unknown as [string, RequestInit][]) expect(init.headers).toBeUndefined();
  });

  it("名称目录异常不影响用户已有模型调用，仍可读出具体模型及 Free 后缀", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const { labelGatewayModels } = await import("./gateway-model-labels.js");
    const result = await labelGatewayModels([{ id: "deepseek-v4-flash-free", name: "deepseek-v4-flash-free", contextWindow: 0 }]);
    expect(result[0]).toMatchObject({ id: "deepseek-v4-flash-free", name: "DeepSeek V4 Flash · Free" });
  });

  it("上游确认收费时不使用 Free 标识，普通私有模型不访问公共目录", async () => {
    const fetch = vi.fn(async () => Response.json({ data: [{ id: "vendor/stale:free", name: "Vendor: Stale", pricing: { prompt: "0.1", completion: "0" } }] }));
    vi.stubGlobal("fetch", fetch);
    const { labelGatewayModels } = await import("./gateway-model-labels.js");
    expect(await labelGatewayModels([{ id: "private", name: "私有模型", contextWindow: 0 }])).toEqual([{ id: "private", name: "私有模型", contextWindow: 0 }]);
    expect(fetch).not.toHaveBeenCalled();
    expect((await labelGatewayModels([{ id: "vendor/stale:free", name: "vendor/stale:free", contextWindow: 0 }]))[0].name).toBe("Vendor / Stale");
  });
});
