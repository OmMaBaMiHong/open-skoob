import type { CapabilitySkillManifest, SkillRegistry, SkillResolutionInput, SkillResolutionResult } from "../skills/types.js";
import { skillReferenceId } from "../skills/registry.js";
import { skillAppliesToDomain } from "@skoob/engine-contracts";

/**
 * 会话级稳定技能集（审计 P0-A 第一分叉点，二次修正）。
 *
 * 技能按「当前这条消息」的触发词子串选择，会让 usedSkills 逐条消息抖动 → system 首段分叉
 * → 自动前缀缓存全废 + Agent 缓存逐出。上一版按「首条消息」冻结 auto 集，又带来两个回归：
 * 首条是「你好」时之后怎么说都触发不了技能；技能升级后仍内联旧正文。
 *
 * 现在的规则：
 * - auto：已授权资产的用途元数据，以及本会话可触发的内置声明，
 *   只列 id/whenToUse，正文由模型按需调 load_skill_body 加载。与用户这条消息说什么无关，
 *   所以 system 逐条稳定；
 * - forced：以本轮请求为准（界面上的技能 chip 每轮都随请求带上，取消勾选即移除）；
 *   有资产时保持用户选定版本；身份或版本一变，缓存 key 跟着变；
 * - disabled 即时生效。
 */
export function sessionSkillCandidates(
  skills: ReadonlyArray<CapabilitySkillManifest>,
  sessionKind: string,
): string[] {
  const kind = sessionKind.trim().toLowerCase();
  return skills
    // Domain changes automatic recommendations, never the user's explicit selection.
    .filter(skill => !["book", "book-create"].includes(kind) || skill.creationDomains === undefined || skillAppliesToDomain(skill, "novel"))
    .filter((skill) => Boolean(skill.assetId) || skill.triggers.some((trigger) => trigger.trim().length > 0)
      || skill.sessionKinds.some((value) => value.toLowerCase() === kind))
    .map(skillReferenceId);
}

export function resolveSessionSkills(
  registry: SkillRegistry,
  input: Pick<SkillResolutionInput, "requestedSkills" | "disabledSkills"> & { readonly sessionKind: string },
): SkillResolutionResult {
  return registry.resolveSkills({
    requestedSkills: input.requestedSkills,
    disabledSkills: input.disabledSkills,
    sessionKind: input.sessionKind,
    candidateSkills: sessionSkillCandidates(registry.listSkills(), input.sessionKind),
  });
}
