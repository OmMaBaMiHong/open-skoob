import { describe, expect, it } from "vitest";
import { stepOutputWriteDenial, stepOwningOutputFile, stepTypeOwningFile, setTruthFileWriteGuard, assertTruthFileWritable } from "../creation-loop/step-output-files.js";

const steps = [
  { id: "intent", type: "intent", status: "confirmed" },
  { id: "worldview", type: "worldview", status: "awaiting_review" },
  { id: "title_synopsis", type: "title_synopsis", status: "pending" },
  { id: "outline", type: "outline", status: "stale" },
  { id: "chapter_plan-1", type: "chapter_plan", status: "confirmed" },
  { id: "chapter_write-1", type: "chapter_write", status: "confirmed" },
  { id: "chapter_write-2", type: "chapter_write", status: "awaiting_review" },
];

describe("step-output-files 映射", () => {
  it("步骤产出文件归到对应步骤类型", () => {
    expect(stepTypeOwningFile("outline/story_frame.md")?.stepType).toBe("worldview");
    expect(stepTypeOwningFile("book_rules.md")?.stepType).toBe("worldview");
    expect(stepTypeOwningFile("synopsis.md")?.stepType).toBe("title_synopsis");
    expect(stepTypeOwningFile("outline/volume_map.md")?.stepType).toBe("outline");
    expect(stepTypeOwningFile("pending_hooks.md")?.stepType).toBe("outline");
    expect(stepTypeOwningFile("outline/cycle_plan.md")?.stepType).toBe("chapter_plan");
    expect(stepTypeOwningFile("chapters/0003_试炼.md")?.stepType).toBe("chapter_write");
  });

  it("非步骤产出的辅助档案不在表内", () => {
    expect(stepTypeOwningFile("roles/major/林奇.md")).toBeNull();
    expect(stepTypeOwningFile("current_focus.md")).toBeNull();
    expect(stepTypeOwningFile("author_intent.md")).toBeNull();
    expect(stepTypeOwningFile("materials/notes.md")).toBeNull();
  });

  it("归到计划里最新的同类步骤；stale 步骤不算", () => {
    expect(stepOwningOutputFile(steps, "outline/volume_map.md")).toBeNull(); // outline 已作废
    expect(stepOwningOutputFile(steps, "chapters/0001_x.md")?.id).toBe("chapter_write-1");
    expect(stepOwningOutputFile(steps, "chapters/0002_x.md")?.id).toBe("chapter_write-2");
    expect(stepOwningOutputFile(steps, "chapters/0009_x.md")).toBeNull(); // 未规划到
    expect(stepOwningOutputFile(steps, "outline/cycle_plan.md")?.id).toBe("chapter_plan-1");
  });

  it("拦截文案指回 novel_pipeline_regenerate", () => {
    const denial = stepOutputWriteDenial(steps, "outline/story_frame.md");
    expect(denial).toContain('novel_pipeline_regenerate(stepId="worldview"');
    expect(stepOutputWriteDenial(steps, "current_focus.md")).toBeNull();
  });
});

describe("聊天写守卫注册", () => {
  it("未注册或不带书时放行", async () => {
    setTruthFileWriteGuard(null);
    await expect(assertTruthFileWritable(null, "outline/story_frame.md")).resolves.toBeUndefined();
    await expect(assertTruthFileWritable("book", "outline/story_frame.md")).resolves.toBeUndefined();
  });

  it("注册后按宿主判定放行或拦截", async () => {
    setTruthFileWriteGuard(async (bookId, fileName) => {
      if (bookId === "loop-book" && fileName === "synopsis.md") throw new Error("步骤产出，走 regenerate");
    });
    await expect(assertTruthFileWritable("loop-book", "synopsis.md")).rejects.toThrow("regenerate");
    await expect(assertTruthFileWritable("loop-book", "roles/major/x.md")).resolves.toBeUndefined();
    setTruthFileWriteGuard(null);
  });
});
