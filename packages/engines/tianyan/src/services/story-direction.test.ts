import { describe, it, expect } from "vitest";
import { STORY_DIRECTIONS, pickRandomDirections, getDirectionById } from "./story-direction.js";

describe("STORY_DIRECTIONS（P0-9 剧情方向模板库）", () => {
  it("8 方向齐全", () => {
    const names = STORY_DIRECTIONS.map((d) => d.id);
    expect(names).toEqual(
      expect.arrayContaining(["热血升级流", "悬疑解密", "群像权谋", "轻松日常", "暗黑致郁", "快节奏爽文", "情感虐恋", "探险夺宝"]),
    );
    // 每方向有特征描述（推演/大纲按方向用）
    for (const d of STORY_DIRECTIONS) {
      expect(d.description.length).toBeGreaterThan(0);
    }
  });

  it("随机取 1-2 个（给用户选）", () => {
    const picked = pickRandomDirections(2);
    expect(picked.length).toBe(2);
    const picked1 = pickRandomDirections(1);
    expect(picked1.length).toBe(1);
  });

  it("取 n 超过总数 → 全量", () => {
    const picked = pickRandomDirections(99);
    expect(picked.length).toBe(STORY_DIRECTIONS.length);
  });

  it("按 id 查方向（持久化恢复）", () => {
    const d = getDirectionById("悬疑解密");
    expect(d?.description).toContain("真相");
  });
});
