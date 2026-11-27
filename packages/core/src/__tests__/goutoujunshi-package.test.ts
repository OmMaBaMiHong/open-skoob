import { expect, it } from "vitest";
import { readGoutoujunshiPackage } from "../skills/goutoujunshi.js";

it("preserves every upstream runtime file and both complete consultation and existing novel methods", async () => {
  const pack = await readGoutoujunshiPackage();
  expect(pack.valid).toBe(true);
  expect(pack.files.filter(file => file.path.startsWith("references/"))).toHaveLength(44);
  const original = JSON.parse(pack.files.find(file => file.path === "upstream.json")!.content);
  expect(original.commit).toBe("fcd71c6c4fb38254f9d4184b27a3fda0a5ebb8f9");
  expect(original.files).toHaveLength(48);
  expect(pack.files.find(file => file.path === "SKILL.md")!.content).toContain("首次明确同意后才启用");
  expect(pack.files.find(file => file.path === "SKOOB.md")!.content).toContain("control_relationship_memory");
  expect(pack.files.find(file => file.path === "SKOOB-NOVEL.md")!.content).toContain("一章最多解锁一到两格");
});
