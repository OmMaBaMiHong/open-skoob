import { describe, it, expect } from "vitest";
import { rankHistoryFrom, type HotboardSnapshotRecord } from "../hotboard/rank-history.js";

const snap = (boardId: string, capturedAt: string, titles: string[]): HotboardSnapshotRecord => ({
  boardId, capturedAt, status: "success",
  items: titles.map((title) => ({ title, url: `https://x/${title}` })) as never,
});

describe("rankHistoryFrom", () => {
  it("名次是榜单里的下标 + 1", () => {
    const h = rankHistoryFrom([snap("weibo", "T1", ["甲", "乙", "丙"])], { keyword: "丙" });
    expect(h).toEqual([{ boardId: "weibo", capturedAt: "T1", rank: 3, title: "丙", url: "https://x/丙" }]);
  });

  it("按传入顺序回看（调用方保证新的在前），到 limit 就停", () => {
    const h = rankHistoryFrom(
      [snap("a", "T3", ["甲"]), snap("a", "T2", ["甲"]), snap("a", "T1", ["甲"])],
      { keyword: "甲", limit: 2 },
    );
    expect(h.map((e) => e.capturedAt)).toEqual(["T3", "T2"]);
  });

  it("归一化包含也算命中（全角/大小写）", () => {
    const h = rankHistoryFrom([snap("a", "T1", ["ＡＩ大模型爆火"])], { keyword: "ai大模型" });
    expect(h).toHaveLength(1);
    // 回的是**榜上的原标题**，不是查询词 —— 页面要显示当时榜上怎么写的
    expect(h[0].title).toBe("ＡＩ大模型爆火");
  });

  it("没上榜的那次快照跳过，不占名次", () => {
    const h = rankHistoryFrom([snap("a", "T2", ["乙"]), snap("a", "T1", ["甲"])], { keyword: "甲" });
    expect(h.map((e) => e.capturedAt)).toEqual(["T1"]);
  });

  it("空关键词直接返回空，不去扫全部快照", () => {
    expect(rankHistoryFrom([snap("a", "T1", ["甲"])], { keyword: "   " })).toEqual([]);
  });
});
