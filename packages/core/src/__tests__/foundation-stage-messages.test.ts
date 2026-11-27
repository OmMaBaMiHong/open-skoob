import { describe, expect, it } from "vitest";
import { CreationFoundationAgent, stageMessages, type CreationFoundationAgentContext } from "../agents/creation-foundation.js";

const agent = new CreationFoundationAgent({ model: "m", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
const system = (stage: string) => (agent as unknown as { stageSystemPrompt: (s: string, l: "zh" | "en") => string }).stageSystemPrompt(stage, "zh");

describe("foundation stage messages", () => {
  // system 里的「当前阶段」让四个阶段之间的公共上下文无法复用缓存。
  it("sends a byte-identical system prompt for every foundation stage", () => {
    const heads = ["worldview", "title_synopsis", "outline", "character"].map((stage) => stageMessages(system(stage), "COMMON")[0]!.content);
    expect(new Set(heads).size).toBe(1);
    expect(heads[0]).not.toContain("当前阶段");
  });

  it("moves the stage name and output contract to the end of the user message", () => {
    const [, user] = stageMessages(system("title_synopsis"), "COMMON\n\n指令");
    expect(user!.content.startsWith("COMMON\n\n指令")).toBe(true);
    expect(user!.content).toContain("当前阶段：title_synopsis");
    expect(user!.content).toContain("\"title\"");
  });
});

import { characterOutlineView } from "../agents/creation-foundation.js";
describe("character outline view", () => {
  it("drops the rendered volumeMap only when the structured bigCycles carry the same content", () => {
    const outline = { storyOverview: "总纲", volumeMap: "总纲\n\n## 第一卷\n目标", bigCycles: [{ id: "B1", title: "第一卷", goal: "目标", chapterRange: "1-40" }], pendingHooks: "悬念", entities: [{ name: "林簿" }], buildKey: "k" };
    expect(characterOutlineView(outline)).toEqual({ storyOverview: "总纲", bigCycles: outline.bigCycles, pendingHooks: "悬念", entities: [{ name: "林簿" }] });
    const legacy = { volumeMap: "只有文字版", pendingHooks: "" };
    expect(characterOutlineView(legacy)).toBe(legacy);
  });
});
