import { describe, expect, it } from "vitest";
import { completeCardAlreadyCovers } from "../agents/agent-sync.js";

const card = { tier: "major", name: "林簿", type: "protagonist", persona: "克制的记账人", appearance: "袖口磨白", bio: "寻找失去的姓名。", goal: "找回名字", conflict: "制度要求遗忘", abilities: "记忆术", relationships: "与稽查员互相试探", growth: "从守规到担责", plot_weight: 99, flow_tags: ["悬疑"] };

describe("agent evolution skip", () => {
  it("skips regenerating a complete card that already contains the new info verbatim", () => {
    expect(completeCardAlreadyCovers(card, "寻找失去的姓名")).toBe(true);
    expect(completeCardAlreadyCovers(card, "  克制的 记账人。")).toBe(true);
  });

  it("still evolves when the info is new or the card is incomplete", () => {
    expect(completeCardAlreadyCovers(card, "在第十章觉醒了第二种能力")).toBe(false);
    expect(completeCardAlreadyCovers({ name: "林簿", bio: "寻找失去的姓名。" }, "寻找失去的姓名")).toBe(false);
  });
});
