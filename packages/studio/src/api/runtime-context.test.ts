/**
 * 运行时上下文 —— 会员 / 模型配置的唯一来源。
 *
 * 身份**不在这里**：它是每个请求的属性（auth-context 从请求头解析），
 * 进程里不该有「当前用户」这种全局缓存 —— 那正是单用户假设的根。
 *
 * 此前会员每个关键操作打一次 sub2api、模型对话与拆书走两条不同路径
 * （实测「对话能用、拆书连不上」）。
 *
 * 缓存的意义不在省 IO，而在**一致性**：同一次创作流程里，会员判定与模型选择
 * 不该因为多调了几次接口而在中途变化。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeContext, getRuntimeContext, __resetRuntimeContext } from "./runtime-context.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "runtime-ctx-"));
  __resetRuntimeContext();
  vi.useRealTimers();
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe("getMembership", () => {
  it("缓存住，不重复打远程 —— 一次流程里判定要一致", async () => {
    const refresh = vi.fn(async () => ({ isMember: true, plan: "year", expiresAt: null }));
    const ctx = new RuntimeContext(root);
    await ctx.getMembership(refresh);
    await ctx.getMembership(refresh);
    await ctx.getMembership(refresh);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("远程失败 → 按非会员处理但**不缓存**", async () => {
    const refresh = vi.fn(async () => { throw new Error("network down"); });
    const ctx = new RuntimeContext(root);
    await expect(ctx.getMembership(refresh)).resolves.toMatchObject({ isMember: false });
    // 不缓存失败：否则一次网络抖动会让用户「一分钟不是会员」
    await ctx.getMembership(refresh);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("登出会连带清掉会员缓存", async () => {
    const refresh = vi.fn(async () => ({ isMember: true, plan: "year", expiresAt: null }));
    const ctx = new RuntimeContext(root);
    await ctx.getMembership(refresh);
    ctx.invalidate("identity");        // 身份变了，会员也必须重新判定
    await ctx.getMembership(refresh);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe("getModels", () => {
  const loader = (llm: Record<string, unknown>) => async () => ({ llm });

  it("bulkModel 独立于主力模型 —— 拆书用便宜的", async () => {
    const sel = await new RuntimeContext(root).getModels(
      loader({ service: "deepseek", defaultModel: "deepseek-v4-pro", bulkModel: "deepseek-v4-flash" }),
    );
    expect(sel).toEqual({
      service: "deepseek", model: "deepseek-v4-pro", bulkModel: "deepseek-v4-flash",
    });
  });

  it("没配 bulkModel → 回落主力模型（宁可贵也不能不跑）", async () => {
    const sel = await new RuntimeContext(root).getModels(
      loader({ service: "deepseek", defaultModel: "deepseek-v4-pro" }),
    );
    expect(sel.bulkModel).toBe("deepseek-v4-pro");
  });

  it("defaultModel 优先于 model（后者是镜像字段）", async () => {
    const sel = await new RuntimeContext(root).getModels(
      loader({ defaultModel: "new-model", model: "old-mirror" }),
    );
    expect(sel.model).toBe("new-model");
  });

  it("配置读不到 → 全空，由调用方回落", async () => {
    const sel = await new RuntimeContext(root).getModels(async () => { throw new Error("no config"); });
    expect(sel).toEqual({ service: undefined, model: undefined, bulkModel: undefined });
  });

  it("invalidate('models') 后重新读 —— 改配置立刻生效", async () => {
    const ctx = new RuntimeContext(root);
    const first = vi.fn(loader({ defaultModel: "a" }));
    await ctx.getModels(first);
    ctx.invalidate("models");
    const sel = await ctx.getModels(loader({ defaultModel: "b" }));
    expect(sel.model).toBe("b");
  });
});

describe("getRuntimeContext", () => {
  it("进程内单例 —— 所有读取点共用一份缓存才谈得上一致", () => {
    expect(getRuntimeContext(root)).toBe(getRuntimeContext(root));
  });
});

describe("身份不再是进程状态", () => {
  it("RuntimeContext 不再提供 getIdentity —— 谁在说话由请求头决定", () => {
    expect("getIdentity" in new RuntimeContext(root)).toBe(false);
  });
});
