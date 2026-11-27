import { describe, expect, it } from "vitest";
import { buildSkillManifest, SKILL_IDS } from "../creation-loop/skill-manifest.js";

describe("skill manifest generation", () => {
  it("maps all step skills (six creation steps + chapter outline) to CapabilitySkillManifest", async () => {
    const manifest = await buildSkillManifest();
    expect(manifest).toHaveLength(SKILL_IDS.length);
    // 虚拟步骤「章节章纲」同样注册进技能库：用户可在技能栏覆盖章纲要素标准。
    expect(manifest.map((m) => m.id)).toContain("creation-chapter-outline");

    const outline = manifest.find((m) => m.id === "creation-outline");
    expect(outline).toBeDefined();
    expect(outline?.name).toBeTruthy();
    expect(outline?.body).toContain("目标");
    expect(outline?.sessionKinds).toContain("book");
    expect(outline?.promptPacks).toContain("creation.outline");
    expect(outline?.toolHints).toContain("canonical_step:outline");
    expect(outline?.source).toBe("external");
  });

  it("assigns unique ids with canonical step references", async () => {
    const manifest = await buildSkillManifest();
    const ids = manifest.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    const steps = manifest.map((m) =>
      m.toolHints.find((h) => h.startsWith("canonical_step:"))?.replace("canonical_step:", ""),
    );
    // canonical_step 用下划线 step 值,与 SKILL_IDS 一一对应
    expect(steps).toEqual(SKILL_IDS.map((entry) => entry.step));
  });

  it("uses the same steps as SKILL_IDS (chapter_outline 虚步骤不在六步轨里)", async () => {
    const manifest = await buildSkillManifest();
    expect(manifest.map((m) => m.id)).toEqual(SKILL_IDS.map((entry) => entry.id));
  });
});

describe("编排总纲", () => {
  /*
   * 总纲不进六步菜单：sessionKinds 为空，装配层拿它当结构参考，
   * 不该出现在「选择 Skill」里。原来这条是靠「落盘后再扫目录」证明的，
   * 技能不落盘之后直接看清单本身。
   */
  it("总纲不带 sessionKinds，不会被菜单选中", async () => {
    const manifest = await buildSkillManifest();
    expect(manifest.map((m) => m.id)).not.toContain("creation-orchestration");
    expect(manifest.every((m) => m.sessionKinds.includes("book"))).toBe(true);
  });
});
