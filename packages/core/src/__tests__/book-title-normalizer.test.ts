import { describe, expect, it } from "vitest";
import { authorsConflict, normalizeBookTitle, sameBookTitle } from "../tianwang/book-title-normalizer.js";

describe("normalizeBookTitle（书名归一适配器）", () => {
  it("同书异名归一为同一个键：修订版/惊叫版/括号注记/繁体", () => {
    const base = normalizeBookTitle("恐怖复苏");
    expect(normalizeBookTitle("恐怖复苏修订版")).toBe(base);
    expect(normalizeBookTitle("恐怖复苏（惊叫版）")).toBe(base);
    expect(normalizeBookTitle("恐怖復甦")).toBe(base); // 台版繁体
    expect(normalizeBookTitle("恐怖复苏：精校版")).toBe(base);
    expect(normalizeBookTitle("【精校】恐怖复苏（无删减）")).toBe(base);
    expect(normalizeBookTitle("恐怖復甦 修訂版")).toBe(base);
  });

  it("不同书不误伤", () => {
    expect(sameBookTitle("恐怖复苏", "恐怖复苏2")).toBe(false);
    expect(sameBookTitle("诡秘之主", "诡秘之主续")).toBe(false);
  });

  it("副标题分隔只取主标题", () => {
    expect(normalizeBookTitle("大奉打更人：许七安的官场路")).toBe(normalizeBookTitle("大奉打更人"));
  });

  it("全剥空时回退原文保证键非空", () => {
    expect(normalizeBookTitle("精校版")).toBe("精校版");
  });

  it("作者冲突判定：占位作者不构成冲突", () => {
    expect(authorsConflict("滚开", "上传材料作者")).toBe(false);
    expect(authorsConflict("滚开", null)).toBe(false);
    expect(authorsConflict("滚开", "滚开")).toBe(false);
    expect(authorsConflict("滚开", "爱潜水的乌贼")).toBe(true);
  });
});
