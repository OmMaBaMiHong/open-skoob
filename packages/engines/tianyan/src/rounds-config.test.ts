import { describe, it, expect } from "vitest";
import { TIANYAN_ROUNDS } from "./rounds-config.js";

describe("TIANYAN_ROUNDS 轮次配置（P0-4 仿真轮次真实化）", () => {
  it("基础仿真 72 轮（对标 MiroShark 72 小时模拟，60min/轮）", () => {
    expect(TIANYAN_ROUNDS.baseSimulationRounds).toBe(72);
  });

  it("每卷增量仿真 12 轮", () => {
    expect(TIANYAN_ROUNDS.volumeSimulationRounds).toBe(12);
  });

  it("聚合世界观/建图/书名/锚点单次 LLM", () => {
    expect(TIANYAN_ROUNDS.ontologyCalls).toBe(1);
    expect(TIANYAN_ROUNDS.nerCalls).toBe(1);
    expect(TIANYAN_ROUNDS.outlineSkeletonCalls).toBe(1);
    expect(TIANYAN_ROUNDS.anchorCalls).toBe(1);
  });
});
