import { describe, expect, it } from "vitest";
import { buildCyclePlanPrompt, validateCyclePlan } from "./plot-loop.js";

function plan(chapterCount: number) {
  const summary = "本章推进剧情主线并持续积累卷末冲突,为主角下一步选择埋下伏笔";
  return {
    cycle: {
      id: "c", index: 1, title: "循环", target_word_count: 10000, chapter_range: `1-${chapterCount}`,
      cycle_goal: "完成", core_conflict: "冲突", start_state: "起", end_state: "终",
      escalations: ["升"], midpoint_reversal: "转", climax: "高", settlement: "结", next_hook: "钩",
    },
    chapter_range: `1-${chapterCount}`,
    chapters: Array.from({ length: chapterCount }, (_, i) => ({
      id: `ch-${i + 1}`, chapter_num: i + 1, title: `章${i + 1}`, role_in_cycle: "推进",
      summary, purpose: "推进", core_event: "事件",
      state_delta: "状态", ending_hook: "countdown" as const, next_chapter_bridge: "衔接",
    })),
    active_chapter: {
      chapter_id: "ch-1", chapter_num: 1, purpose: "引入", pov: "主角", opening_hook: "开场",
      five_part_arc: Array.from({ length: 5 }, (_, i) => ({ stage: i + 1, cause: "因", action: "动", consequence: "果" })),
      scenes: [{ beat: "开场", characters: ["主角"], location: "地", outcome: "果" }],
      protagonist_reaction: "反", bystander_feedback: "评", reversal: "转", payoff: "兑",
      gain_review: "收", state_changes: ["变"], foreshadow: null, ending_hook: "countdown" as const, hook_reason: "因",
    },
  };
}

describe("validateCyclePlan", () => {
  it("rejects a short 3-chapter cycle without allowShortCycle (long-form default)", () => {
    expect(() => validateCyclePlan(plan(3) as never)).toThrow(/10-15/);
  });

  it("accepts a short 3-chapter cycle when allowShortCycle is set (short fiction)", () => {
    expect(() => validateCyclePlan(plan(3) as never, { allowShortCycle: true })).not.toThrow();
  });

  it("accepts a normal 12-chapter long-form cycle", () => {
    expect(() => validateCyclePlan(plan(12) as never)).not.toThrow();
  });

  it("accepts the final remainder (2-9 chapters) of a long book with allowShortCycle", () => {
    expect(() => validateCyclePlan(plan(7) as never, { allowShortCycle: true })).not.toThrow();
  });
});

describe("buildCyclePlanPrompt", () => {
  it("carries review feedback so a rejected cycle is re-planned on the same volume", () => {
    const prompt = buildCyclePlanPrompt(
      "大纲：第 1 卷青山中学",
      5,
      "skill body",
      undefined,
      "反派动机不明，需要明确黑佛公司的目标。",
    );
    expect(prompt).toContain("作者修改意见");
    expect(prompt).toContain("反派动机不明");
  });

  it("omits feedback when none is given", () => {
    const prompt = buildCyclePlanPrompt("大纲", 1, "skill body");
    expect(prompt).not.toContain("作者修改意见");
  });
});
