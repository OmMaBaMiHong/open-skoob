import { describe, expect, it } from "vitest";
import {
  CREATION_EXPERT_SKILL_LIBRARY as SKILL_LIB,
  creationExpertSkillFiles as buildSkillFiles,
} from "../creation-experts/skill-catalog.js";
import {
  CHARACTER_DEFAULT_SKILL_IDS as CHAR_SKILLS,
  DECONSTRUCTION_EXPERT_ROLES as DECON_ROLES,
  DECONSTRUCTION_STAGE_TO_EXPERT_ROLE as DECON_STAGE_MAP,
  DETERMINISTIC_DECONSTRUCTION_MASTER_IDS as DET_MASTERS,
  NOVEL_EXPERT_ROLES as NOVEL_ROLES,
  NOVEL_STEP_TO_EXPERT_ROLE as NOVEL_STEP_MAP,
} from "../creation-experts/rosters.js";
import { CREATION_STEP_LABELS_ZH } from "../creation-loop/step-labels.js";

describe("creation expert Bot rosters and skill catalog", () => {
  it("defines 7 novel-writing expert Bots, 5 AI deconstruction expert Bots, and 3 character default Skills with complete Skill bindings", () => {
    expect(NOVEL_ROLES).toHaveLength(7);
    expect(DECON_ROLES).toHaveLength(5);
    expect(CHAR_SKILLS).toHaveLength(3);
    expect(SKILL_LIB).toHaveLength(15);

    const skillIds = new Set(SKILL_LIB.map(s => s.id));
    for (const role of [...NOVEL_ROLES, ...DECON_ROLES]) {
      expect(role.methods.length).toBeGreaterThan(0);
      for (const id of role.methods) expect(skillIds.has(id)).toBe(true);
    }
    for (const id of CHAR_SKILLS) expect(skillIds.has(id)).toBe(true);

    // Deterministic zero-LLM stages must NOT be turned into LLM Bots
    const aiDeconIds = new Set(DECON_ROLES.map(r => r.role));
    for (const det of DET_MASTERS) {
      expect(aiDeconIds.has(det)).toBe(false);
    }
  });

  it("maps every creation-loop step and AI deconstruction stage to a valid expert Bot role", () => {
    const novelRoleIds = new Set(NOVEL_ROLES.map(r => r.role));
    for (const step of Object.keys(CREATION_STEP_LABELS_ZH)) {
      const role = NOVEL_STEP_MAP[step];
      expect(role, `missing novel expert mapping for step ${step}`).toBeDefined();
      expect(novelRoleIds.has(role!)).toBe(true);
    }
    const deconRoleIds = new Set(DECON_ROLES.map(r => r.role));
    for (const role of Object.values(DECON_STAGE_MAP)) {
      expect(deconRoleIds.has(role)).toBe(true);
    }
  });

  it("loads SKILL.md and embedded craft reference files cleanly for every skill", () => {
    for (const skill of SKILL_LIB) {
      const files = buildSkillFiles(skill);
      expect(files[0]?.path).toBe("SKILL.md");
      expect(files[0]?.content).toContain(`id: ${JSON.stringify(skill.id)}`);
      expect(files[0]?.content).toContain(skill.name);
      if (skill.referenceFiles?.length) {
        expect(files.length).toBeGreaterThan(1);
        for (const file of files.slice(1)) {
          expect(file.content.trim().length).toBeGreaterThan(50);
        }
      }
    }
  });
});
