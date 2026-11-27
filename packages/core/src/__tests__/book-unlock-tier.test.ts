import { describe, expect, it } from "vitest";
import { tierForWords } from "../db/book-unlock-store.js";

const tiers = [
  { minWords: 300_000, priceYuan: 2 },
  { minWords: 1_000_000, priceYuan: 10 },
];

describe("tierForWords", () => {
  it("低于首档 = 创作初期，不可解锁", () => {
    expect(tierForWords(0, tiers)).toBeNull();
    expect(tierForWords(299_999, tiers)).toBeNull();
  });

  it("按字数命中档位，取 words >= minWords 的最后一档", () => {
    expect(tierForWords(300_000, tiers)).toEqual({ minWords: 300_000, priceYuan: 2 });
    expect(tierForWords(999_999, tiers)).toEqual({ minWords: 300_000, priceYuan: 2 });
    expect(tierForWords(1_000_000, tiers)).toEqual({ minWords: 1_000_000, priceYuan: 10 });
    expect(tierForWords(2_000_000, tiers)).toEqual({ minWords: 1_000_000, priceYuan: 10 });
  });

  it("配置乱序也能正确命中；空档位一律不可解锁", () => {
    const shuffled = [tiers[1], tiers[0]];
    expect(tierForWords(500_000, shuffled)).toEqual({ minWords: 300_000, priceYuan: 2 });
    expect(tierForWords(500_000, [])).toBeNull();
  });

  it("非法字数一律不可解锁", () => {
    expect(tierForWords(Number.NaN, tiers)).toBeNull();
    expect(tierForWords(-1, tiers)).toBeNull();
  });
});
