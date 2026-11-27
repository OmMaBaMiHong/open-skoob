/** 份额：一半平分 + 一半按贡献；合计 10000；没有贡献时就是平分。 */
import { describe, expect, it } from "vitest";
import { computeShares } from "../cocreation/revenue.js";

describe("共创份额", () => {
  it("没有贡献 → 平分，尾差给发起人", () => {
    const s = computeShares(["a", "b", "c"], new Map(), new Map());
    expect(s.map((x) => x.shareBps)).toEqual([3334, 3333, 3333]);
  });
  it("一半平分 + 一半按贡献：a 写 6 章，b 写 2 章、2 条提案被采纳", () => {
    const s = computeShares(["a", "b"], new Map([["a", 6], ["b", 2]]), new Map([["b", 2]]));
    // 点数 a=6，b=2.4，总 8.4；a = 0.25 + 0.5×6/8.4
    expect(s[0]!.points).toBe(6);
    expect(s[1]!.points).toBe(2.4);
    expect(s[0]!.shareBps + s[1]!.shareBps).toBe(10000);
    expect(s[0]!.shareBps).toBe(6072);
  });
  it("只有一个人 → 全部", () => {
    expect(computeShares(["a"], new Map([["a", 3]]), new Map())[0]!.shareBps).toBe(10000);
  });
});
