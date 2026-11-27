import { describe, expect, it } from "vitest";
import * as scoring from "../adaptation-scoring.js";

describe("75-point adaptation policy", () => {
  it("computes the approved 84-point example and preserves six contributions", () => {
    const result = scoring.scoreAdaptation({ D: scoring.known(90), M: scoring.known(80), X: scoring.known(85), H: scoring.known(80), O: scoring.known(80), E: scoring.known(80) });
    expect(result.score).toBe(84);
    expect(result.decision).toBe("eligible");
    expect(result.contributions).toMatchObject({ D: 27, M: 16, X: 17, H: 12, O: 8, E: 4 });
  });
  it("includes 75, excludes 74.99, and does not round into eligibility", () => {
    const input = (n: number) => Object.fromEntries(["D","M","X","H","O","E"].map(k => [k, scoring.known(n)])) as Parameters<typeof scoring.scoreAdaptation>[0];
    expect(scoring.scoreAdaptation(input(75)).decision).toBe("eligible");
    expect(scoring.scoreAdaptation(input(74.99)).decision).toBe("material_only");
  });
  it("caps hot but mismatched ideas even when the raw score reaches 75", () => {
    const result = scoring.scoreAdaptation({ D: scoring.known(90), M: scoring.known(80), X: scoring.known(40), H: scoring.known(80), O: scoring.known(80), E: scoring.known(80) });
    expect(result.rawScore).toBe(75);
    expect(result.score).toBe(74);
    expect(result.decision).not.toBe("eligible");
  });
  it("does not approve a score that crosses 75 only because missing data was filled", () => {
    const result = scoring.scoreAdaptation({ D: scoring.known(90), M: scoring.unknown("no scan history"), X: scoring.known(90), H: scoring.known(90), O: scoring.known(90), E: scoring.known(80) });
    expect(result.score).toBeGreaterThan(75);
    expect(result.low).toBeLessThan(75);
    expect(result.decision).toBe("needs_material");
    expect(result.missing).toContain("no scan history");
  });
  it("preserves nested missing evidence instead of treating a neutral book score as known", () => {
    const book = scoring.weighted([[scoring.known(100), .5], [scoring.unknown("rating count"), .5]]);
    const market = scoring.weighted([[book, .5], [scoring.known(80), .5]]);
    expect(market).toMatchObject({ value: 77.5, low: 65, high: 90 });
    expect(market.missing).toContain("rating count");
  });
  it("does not claim valid ranks for sparse or partial captures", () => {
    expect(scoring.rankScore(1, 50, true).value).toBe(100);
    expect(scoring.rankScore(10, 50, true).value).toBeCloseTo(81.63265);
    expect(scoring.rankScore(1, 4, true).missing.length).toBeGreaterThan(0);
    expect(scoring.rankScore(1, 50, false).missing.length).toBeGreaterThan(0);
  });
  it("normalizes ties and shrinks small reader samples", () => {
    expect(scoring.percentile(10, [10,10,10])).toBe(50);
    expect(scoring.shrinkRating(10, 1, 8)).toBeCloseTo(8.01980198);
    expect(scoring.shrinkRating(10, 1000, 8)).toBeGreaterThan(9.8);
  });
  it("rejects invalid numeric evidence instead of silently approving it", () => {
    expect(() => scoring.known(Number.NaN)).toThrow();
    expect(() => scoring.known(101)).toThrow();
  });
});
