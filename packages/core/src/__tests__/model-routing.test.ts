/**
 * 模型路由校验 —— 只在**能证伪**时拦。
 *
 * 这条规则的边界比功能本身更重要：拦错了，用户配一个上游刚上架、我们还不知道
 * 的模型就会被挡住，而他没有任何绕过的办法。
 */
import { describe, expect, it } from "vitest";
import { checkModelRoute } from "../llm/model-routing.js";

const models = (...ids: string[]) => async () => ids.map((id) => ({ id }));

describe("checkModelRoute", () => {
  it("清单里有就放行", async () => {
    const r = await checkModelRoute("deepseek", "deepseek-v4-pro", models("deepseek-v4-pro", "deepseek-v4-flash"));
    expect(r.ok).toBe(true);
  });

  it("清单里没有就拦下，并说清楚该怎么办", async () => {
    // 这就是那次真实故障：agnes 的模型配在了 deepseek 上。
    const r = await checkModelRoute("deepseek", "agnes-2.5-pro", models("deepseek-v4-pro", "deepseek-v4-flash"));
    expect(r.ok).toBe(false);
    expect(r.message).toContain("deepseek 上没有 agnes-2.5-pro");
    expect(r.message).toContain("deepseek-v4-pro");
    expect(r.available).toEqual(["deepseek-v4-pro", "deepseek-v4-flash"]);
  });

  it("大小写不敏感", async () => {
    expect((await checkModelRoute("x", "GPT-5", models("gpt-5"))).ok).toBe(true);
  });

  /* ── 下面几条是「不知道 ≠ 不行」的边界 ── */

  it("探测失败：放行", async () => {
    const r = await checkModelRoute("deepseek", "whatever", async () => { throw new Error("网络超时"); });
    expect(r.ok).toBe(true);
  });

  it("清单为空：放行（没配 key、上游不支持 /models 都会是空）", async () => {
    expect((await checkModelRoute("deepseek", "whatever", models())).ok).toBe(true);
  });

  it("没给服务商或模型：放行（局部更新时字段本来就可能不带）", async () => {
    expect((await checkModelRoute("", "m", models("other"))).ok).toBe(true);
    expect((await checkModelRoute("s", "", models("other"))).ok).toBe(true);
  });

  it("可用模型只列前几个，避免报错刷屏", async () => {
    const many = Array.from({ length: 30 }, (_, i) => `m${i}`);
    const r = await checkModelRoute("s", "不存在", models(...many));
    expect(r.available).toHaveLength(8);
    expect(r.message).toContain("等");
  });
});
