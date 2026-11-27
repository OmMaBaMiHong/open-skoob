/**
 * 写模型配置的收口层。
 *
 * 这里测的两件事同样重要：
 *   1. 打不通的组合存不进去（否则表现是「角色不说话」，从现象查不到配置）；
 *   2. **不能拦过头** —— 上游刚上架、我们还不知道的模型必须能配，否则用户
 *      没有任何绕过的办法。
 */
import { describe, expect, it } from "vitest";
import { saveModelConfigChecked, ModelRouteRejected, NO_MODEL_PROBE } from "./model-config-write.js";
import { readUserModelConfig, saveUserModelConfig, syncUserFromSub2api } from "@skoob/core/db";

/** 每家服务商有哪些模型（假的上游 /models）。 */
const UPSTREAM: Record<string, string[]> = {
  deepseek: ["deepseek-v4-pro", "deepseek-v4-flash"],
  "custom:Env LLM": ["agnes-2.5-pro"],
  moonshot: ["kimi-k2.5"],
};
const probe = async (service: string) => (UPSTREAM[service] ?? []).map((id) => ({ id }));

let seq = 0;
const newUser = async (): Promise<string> => {
  const id = `mcw-${++seq}-${Date.now()}`;
  await syncUserFromSub2api({ id, username: id });
  return id;
};

describe("saveModelConfigChecked", () => {
  it("模型属于这家：存得进去", async () => {
    const u = await newUser();
    const { config } = await saveModelConfigChecked(u,
      { serviceKey: "deepseek", defaultModel: "deepseek-v4-pro" }, probe);
    expect(config.serviceKey).toBe("deepseek");
    expect(config.defaultModel).toBe("deepseek-v4-pro");
  });

  it("模型不属于这家：存不进去", async () => {
    const u = await newUser();
    // 这就是那次真实故障的组合。
    await expect(saveModelConfigChecked(u,
      { serviceKey: "deepseek", defaultModel: "agnes-2.5-pro" }, probe))
      .rejects.toBeInstanceOf(ModelRouteRejected);
    // 拒绝之后库里不该留下半截（读回来是空配置，不是写了一半的行）。
    const after = await readUserModelConfig(u);
    expect(after.serviceKey).toBeNull();
    expect(after.defaultModel).toBeNull();
  });

  it("批量档同样要过", async () => {
    const u = await newUser();
    await expect(saveModelConfigChecked(u,
      { serviceKey: "deepseek", bulkModel: "kimi-k2.5" }, probe))
      .rejects.toBeInstanceOf(ModelRouteRejected);
  });

  it("模型路由：对象形态按它自带的服务商校验，不按默认那家", async () => {
    const u = await newUser();
    // image 走 Env LLM，尽管默认服务商是 deepseek —— 这才是「模型自带路由」。
    const { config } = await saveModelConfigChecked(u, {
      serviceKey: "deepseek",
      overrides: { image: { model: "agnes-2.5-pro", service: "custom:Env LLM" } },
    }, probe);
    expect(config.overrides.image).toEqual({ model: "agnes-2.5-pro", service: "custom:Env LLM" });
  });

  it("模型路由：裸字符串走默认服务商，对不上照样拒", async () => {
    const u = await newUser();
    await expect(saveModelConfigChecked(u,
      { serviceKey: "deepseek", overrides: { "deai-scorer": "agnes-2.5-pro" } }, probe))
      .rejects.toBeInstanceOf(ModelRouteRejected);
  });

  it("报错要说清楚这家有什么", async () => {
    const u = await newUser();
    const err = await saveModelConfigChecked(u,
      { serviceKey: "deepseek", defaultModel: "agnes-2.5-pro" }, probe).catch((e) => e);
    expect(err).toBeInstanceOf(ModelRouteRejected);
    expect((err as ModelRouteRejected).available).toEqual(["deepseek-v4-pro", "deepseek-v4-flash"]);
  });

  /* ── 漂移：换服务商时回头看已经存着的模型 ── */

  it("只换服务商：旧的默认模型不属于新那家就清掉，并说明清了什么", async () => {
    const u = await newUser();
    await saveUserModelConfig(u, { serviceKey: "deepseek", defaultModel: "deepseek-v4-pro" });

    const { config, cleared } = await saveModelConfigChecked(u, { serviceKey: "moonshot" }, probe);
    expect(config.serviceKey).toBe("moonshot");
    // 留着就是一个指向别家模型的值，下次调用打不通还看不出为什么。
    expect(config.defaultModel).toBeNull();
    expect(cleared).toEqual(["defaultModel"]);
  });

  it("只换服务商：旧模型在新那家也有就留着", async () => {
    const u = await newUser();
    await saveUserModelConfig(u, { serviceKey: "deepseek", defaultModel: "deepseek-v4-pro" });
    UPSTREAM["gaotk-like"] = ["deepseek-v4-pro"];
    const { config, cleared } = await saveModelConfigChecked(u, { serviceKey: "gaotk-like" }, probe);
    expect(config.defaultModel).toBe("deepseek-v4-pro");
    expect(cleared).toEqual([]);
  });

  it("同时换服务商和模型：以这次传的为准，不去清", async () => {
    const u = await newUser();
    await saveUserModelConfig(u, { serviceKey: "deepseek", defaultModel: "deepseek-v4-pro" });
    const { config, cleared } = await saveModelConfigChecked(u,
      { serviceKey: "moonshot", defaultModel: "kimi-k2.5" }, probe);
    expect(config.defaultModel).toBe("kimi-k2.5");
    expect(cleared).toEqual([]);
  });

  /* ── 不能拦过头 ── */

  it("探不到清单就放行（网络抖动不该挡住保存）", async () => {
    const u = await newUser();
    const { config } = await saveModelConfigChecked(u,
      { serviceKey: "whatever", defaultModel: "brand-new-model" },
      async () => { throw new Error("超时"); });
    expect(config.defaultModel).toBe("brand-new-model");
  });

  it("NO_MODEL_PROBE = 显式表态不校验", async () => {
    const u = await newUser();
    const { config } = await saveModelConfigChecked(u,
      { serviceKey: "deepseek", defaultModel: "agnes-2.5-pro" }, NO_MODEL_PROBE);
    // 这对组合本来是要拒的；说明「不校验」是真的不校验，而不是悄悄放宽尺度。
    expect(config.defaultModel).toBe("agnes-2.5-pro");
  });

  it("清单为空就放行（没配 key、上游不支持 /models）", async () => {
    const u = await newUser();
    const { config } = await saveModelConfigChecked(u,
      { serviceKey: "unknown-vendor", defaultModel: "x" }, probe);
    expect(config.defaultModel).toBe("x");
  });

  it("只改和模型无关的字段：一次都不探", async () => {
    const u = await newUser();
    let probed = 0;
    await saveModelConfigChecked(u,
      { services: [{ service: "custom", name: "A" }] },
      async (s) => { probed++; return (UPSTREAM[s] ?? []).map((id) => ({ id })); });
    expect(probed).toBe(0);
  });

  it("清空模型不触发校验（null 不是一个要校验的模型）", async () => {
    const u = await newUser();
    await saveUserModelConfig(u, { serviceKey: "deepseek", defaultModel: "deepseek-v4-pro" });
    const { config } = await saveModelConfigChecked(u, { serviceKey: null, defaultModel: null }, probe);
    expect(config.serviceKey).toBeNull();
    expect(config.defaultModel).toBeNull();
  });
});
