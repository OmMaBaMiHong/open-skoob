/**
 * Creation Loop skill 技能库注册 — Niubix skill md → CapabilitySkillManifest。
 *
 * studio 技能库(`/api/v1/skills`)只认 `CapabilitySkillManifest` 形态。
 * 本模块把六步 skill 从 `skill-assembly.ts`(Niubix md 解析)转换成这个形态,
 * 使 SkillsPage 可查看、ChatPage「选择 Skill」菜单可勾选。
 *
 * 只做转换,不落盘:技能存在库里(asset_content),投影成文件那套已经删掉。
 */
import type { CapabilitySkillManifest } from "../skills/types.js";
import {
  getStepSkillProtocol,
  renderSkill,
  type CreationStep,
} from "./skill-assembly.js";

/** 步骤 skill 注册清单(id 唯一;canonical_step 供装配层映射回步骤)。
 *  chapter_outline 是虚拟步骤(不占创作步骤位)：章节章纲/场景节拍/章摘要口径的要素标准。 */
export const SKILL_IDS: ReadonlyArray<{ step: CreationStep; id: string; name: string }> = [
  { step: "worldview", id: "creation-worldview", name: "世界观设定" },
  { step: "title_synopsis", id: "creation-title-synopsis", name: "书名与简介" },
  { step: "outline", id: "creation-outline", name: "全书大纲" },
  { step: "character", id: "creation-character", name: "角色设计" },
  { step: "chapter_plan", id: "creation-chapter-plan", name: "卷与循环规划" },
  { step: "chapter_write", id: "creation-chapter-write", name: "章节正文" },
  { step: "chapter_outline", id: "creation-chapter-outline", name: "章节章纲" },
];

/** 生成六步 CapabilitySkillManifest(从 skill md 读盘,校验通过才产出)。 */
export async function buildSkillManifest(
  skillsRoot?: string,
): Promise<ReadonlyArray<CapabilitySkillManifest>> {
  const manifests: CapabilitySkillManifest[] = [];
  for (const entry of SKILL_IDS) {
    const protocol = await getStepSkillProtocol(entry.step, skillsRoot);
    manifests.push({
      id: entry.id,
      name: entry.name,
      description: protocol.objective,
      // 一句话能力标签由 Skill 自己的 frontmatter whenToUse 声明（2026-10-29
      // 用户裁决：禁模板拼接，写 Skill 实际提供什么）；没有时退 objective。
      whenToUse: protocol.whenToUse ?? protocol.objective,
      triggers: [entry.name, entry.step],
      sessionKinds: ["book"],
      promptPacks: [`creation.${entry.step}`],
      toolHints: [`canonical_step:${entry.step}`],
      contextNeeds: [],
      body: renderSkill(protocol),
      source: "external",
    });
  }
  return manifests;
}
