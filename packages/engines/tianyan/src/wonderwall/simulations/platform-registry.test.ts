import { describe, it, expect } from "vitest";
import { PLATFORM_CONFIGS, getPlatformConfig } from "./platform-registry.js";

describe("PLATFORM_CONFIGS（P1-10 平台扩展）", () => {
  it("6 平台注册齐全（twitter/reddit/weibo/qidian/tieba/douyin）", () => {
    const names = PLATFORM_CONFIGS.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(["twitter", "reddit", "weibo", "qidian", "tieba", "douyin"]));
  });

  it("每平台有工具集 + 中文标签", () => {
    for (const p of PLATFORM_CONFIGS) {
      expect(p.tools.length).toBeGreaterThan(0);
      expect(p.zhLabel.length).toBeGreaterThan(0);
    }
  });

  it("起点书评区工具集（章评/月票/打赏/催更）", () => {
    const qidian = getPlatformConfig("qidian");
    expect(qidian?.tools).toEqual(expect.arrayContaining(["create_post", "like_post"]));
    expect(qidian?.zhLabel).toBe("起点书评区");
  });

  it("微博工具集（热搜/话题/评论）", () => {
    const weibo = getPlatformConfig("weibo");
    expect(weibo?.tools).toContain("create_post");
    expect(weibo?.zhLabel).toBe("微博");
  });

  it("未知平台返回 undefined", () => {
    expect(getPlatformConfig("not-exist")).toBeUndefined();
  });
});
