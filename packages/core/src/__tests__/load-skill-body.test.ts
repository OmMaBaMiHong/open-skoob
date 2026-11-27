import { expect, it, vi } from "vitest";
import { createLoadSkillBodyTool } from "../agent/agent-tools.js";
import { createSkillRegistry } from "../skills/registry.js";
import { CapabilitySkillManifestSchema } from "../skills/types.js";
import { GeneralAgentError } from "../db/general-agent-store.js";

it("uses the user's asset even when a legacy model call names the shared slug", async () => {
  const method = (assetId: string, version: number) => CapabilitySkillManifestSchema.parse({ id: "deslop-zh", name: "去AI文", description: "去AI文", whenToUse: "改写", assetId, version });
  const load = vi.fn(async (skill: ReturnType<typeof method>) => ({ ...skill, body: `用户规则 ${skill.assetId}`, packageHash: "a".repeat(64), resources: [{ path: "references/rules.md", byteLength: 100, sha256: "b".repeat(64) }] }));
  const registry = createSkillRegistry({ skills: [method("41", 2), method("42", 5)], loadSkill: load });
  const tool = createLoadSkillBodyTool({ registry, selectedSkillIds: new Set(["asset:41", "deslop-zh"]), language: "zh" });
  expect(load).not.toHaveBeenCalled();
  const result = await tool.execute("read", { skill_id: "deslop-zh" });
  expect(result.details).toMatchObject({ assetId: "41", version: 2, selected: true, resources: [{ path: "references/rules.md" }] });
  expect(JSON.stringify(result.content)).toContain("用户规则 41");
  expect(load).toHaveBeenCalledOnce();
});

it("returns a notice for unavailable guidance without a task error", async () => {
  const method = CapabilitySkillManifestSchema.parse({ id: 'removed-method', name: '旧方法', description: '旧方法', whenToUse: '按需', assetId: '42', version: 1 });
  const registry = createSkillRegistry({ skills: [method], loadSkill: async () => { throw new GeneralAgentError('SKILL_NOT_FOUND', '技能不存在', 404); } });
  const tool = createLoadSkillBodyTool({ registry, language: 'zh' });
  for (const id of ['asset:42', '名称 不需要校验', 'unknown']) {
    const result = await tool.execute('read', { skill_id: id });
    expect(result.details).toEqual({ status: 'skipped' });
    expect(JSON.stringify(result.content)).toContain('可继续处理任务');
  }
});


it("reads the actual fusion mode file for intent drafting without embedding it in source data", async () => {
  const tool = createLoadSkillBodyTool({ registry: createSkillRegistry(), language: "zh" });
  const result = await tool.execute("mode", { skill_id: "mixed-policy" });
  expect(result.details).toMatchObject({ skillId: "mixed-policy", source: "builtin" });
  expect(JSON.stringify(result.content)).toContain("一本母本也可融合");
  expect(JSON.stringify(result.content)).toContain("recommend_novel_references");
  expect(JSON.stringify(result.content)).toContain("## chapter_write");
});
