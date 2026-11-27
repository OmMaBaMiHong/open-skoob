import { describe, expect, it } from "vitest";
import { rewardStrategyOf } from "./template-reward-strategy.js";

describe("template reward strategy", () => {
  it("prices each template type per the 2026-10-09 decision", () => {
    expect(rewardStrategyOf("book").bountyYuan).toBe(5);
    expect(rewardStrategyOf("agent").bountyYuan).toBe(1);
    expect(rewardStrategyOf("genre").bountyYuan).toBe(1);
  });

  it("keeps the review policy an open slot (manual) until the boss decides", () => {
    for (const type of ["book", "agent", "genre"] as const) {
      const strategy = rewardStrategyOf(type);
      expect(strategy.reviewPolicy()).toEqual({ mode: "manual" });
      expect(strategy.channel).toBe("balance");
    }
  });
});
