import { describe, expect, it } from "vitest";
import { normalizeHotboardMatches } from "./hotboard-match";

describe("homepage hotboard search response", () => {
  it("accepts the real PG flat result and retains title, source link and summary", () => {
    const item = { id: "12306", title: "12306已拒绝出票", url: "https://www.toutiao.com/trending/123", summary: "完整内容", heatLabel: "28836004" };
    const [result] = normalizeHotboardMatches([item]);
    expect(result.item).toEqual(item);
    expect(result.boardName).toBe("www.toutiao.com");
    expect(result.boardId).toBe("");
  });
  it("preserves rich board metadata supplied by the existing response", () => {
    const rich = { boardId: "weibo", boardName: "微博", item: { id: "x", title: "完整标题" }, matchedKeywords: ["标题"] };
    expect(normalizeHotboardMatches([rich])).toEqual([rich]);
  });
  it("handles results without a source URL and empty search results", () => {
    expect(normalizeHotboardMatches([{ id: "x", title: "无链接条目" }])[0].boardName).toBe("热点来源");
    expect(normalizeHotboardMatches([])).toEqual([]);
  });
});
