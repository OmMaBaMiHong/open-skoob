import { describe, expect, it } from "vitest";
import { rrfFuse } from "./fusion.js";

describe("rrfFuse", () => {
  it("ranks ids present in both lists above single-list ids", () => {
    const fused = rrfFuse([
      ["a", "b", "c"],
      ["b", "a", "d"],
    ]);
    expect(fused.slice(0, 2)).toEqual(["a", "b"]);
    expect(fused).toContain("c");
    expect(fused).toContain("d");
  });

  it("handles empty lists and dedupes", () => {
    expect(rrfFuse([[], []])).toEqual([]);
    expect(rrfFuse([["a", "a"], ["a"]])).toEqual(["a"]);
  });
});
