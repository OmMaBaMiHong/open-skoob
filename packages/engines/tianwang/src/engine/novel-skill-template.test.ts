import { expect, it } from "vitest";
import { NOVEL_SKILL_BODY } from "./novel-skill-template.js";
it("keeps source querying separate from creation mode orchestration", () => {
  expect(NOVEL_SKILL_BODY).toContain("索引、资产、证据与图谱");
  expect(NOVEL_SKILL_BODY).not.toContain("小说参考编排");
  expect(NOVEL_SKILL_BODY).not.toContain("先确认");
  expect(NOVEL_SKILL_BODY).not.toContain("混改");
});
