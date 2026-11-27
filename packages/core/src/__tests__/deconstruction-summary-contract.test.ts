import { expect, it } from "vitest";
import { CycleBriefSchema, VolumeBriefSchema } from "../tianwang/summary-contract.js";
it("preserves ordered text lists and existing text", () => {
  const cycle = CycleBriefSchema.parse({ title: "夺宝", summary: "完整事件", goal: "取回宝物", escalations: ["失去入口", "盟友退场"], endState: "宝物已毁，未取回" });
  expect(cycle.escalations).toBe("失去入口\n盟友退场");
  expect(cycle.endState).toBe("宝物已毁，未取回");
  expect(VolumeBriefSchema.parse({ title: "入京", goal: "救人", volume: { name: "京城", factions: ["甲", "乙"] } }).volume.factions).toBe("甲\n乙");
});
it("rejects objects and empty essential content", () => {
  expect(CycleBriefSchema.safeParse({ title: "x", summary: "y", escalations: [{ text: "不可静默丢弃" }] }).success).toBe(false);
  expect(CycleBriefSchema.safeParse({ title: "x", summary: [] }).success).toBe(false);
});
