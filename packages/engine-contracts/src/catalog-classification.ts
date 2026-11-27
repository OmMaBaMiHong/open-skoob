/** 用途与来源分开；稳定 ID 的规则仅用于兼容尚未补记用途的旧数据。 */
export const SKILL_CATALOG_GROUPS = ["strategist", "source-team", "creation", "writing-craft", "quality", "genre", "external", "builtin", "other"] as const;
export type SkillCatalogGroup = typeof SKILL_CATALOG_GROUPS[number];
export function skillCatalogGroup(skill: { id: string; catalogGroup?: string; source?: string; sourceGraphId?: string; toolHints?: readonly string[] }): SkillCatalogGroup {
  if (skill.sourceGraphId || skill.id.startsWith("novel-source-") || skill.toolHints?.some(hint => hint === "novel-index" || hint === "query_novel_index")) return "source-team";
  if (SKILL_CATALOG_GROUPS.includes(skill.catalogGroup as SkillCatalogGroup)) return skill.catalogGroup as SkillCatalogGroup;
  if (skill.id.startsWith("strategist-")) return "strategist";
  if (skill.id.startsWith("creation-")) return "creation";
  if (skill.id.startsWith("golden-")) return "writing-craft";
  if (["chapter-quality-gate", "deslop-zh"].includes(skill.id)) return "quality";
  if (/^(tianmo-|genre-)/.test(skill.id)) return "genre";
  if (skill.source === "external" || skill.id.startsWith("novel-")) return "external";
  return skill.source === "builtin" ? "builtin" : "other";
}

const ENTITY_KINDS: Readonly<Record<string, string>> = {
  character: "character", person: "character", 人物: "character", 角色: "character",
  organization: "organization", 组织: "organization", 势力: "organization", 机构: "organization",
  faction: "faction", 派系: "faction", artifact: "artifact", item: "artifact", 器物: "artifact", 道具: "artifact",
  ability: "ability", 能力: "ability", 术法: "ability", creature: "creature", 生物: "creature",
  concept: "concept", 概念: "concept", location: "location", 地点: "location", 地图: "location",
  rule: "rule", 规则: "rule", event: "event", 事件: "event", resource: "resource", 资源: "resource",
};
/** 开放实体类别：归一已知别名，未知类别原样保留。 */
export function normalizeAgentKind(kind: string): string {
  const key = kind.trim().toLowerCase();
  return Object.hasOwn(ENTITY_KINDS, key) ? ENTITY_KINDS[key]! : kind.trim();
}
/** 旧画像索引无需重新向量化即可按归一后的实体类别检索。 */
export function agentKindAliases(kind: string): string[] {
  const canonical = normalizeAgentKind(kind);
  return Object.keys(ENTITY_KINDS).filter(alias => ENTITY_KINDS[alias] === canonical);
}
/** 只修复把实体类别误填进剧情身份的记录；不猜测或覆盖开放的新剧情身份。 */
export function normalizeAgentClassification(input: { kind?: string; agentType?: string }) {
  const rawType = input.agentType?.trim() ?? "";
  const entityType = Object.hasOwn(ENTITY_KINDS, rawType.toLowerCase()) ? ENTITY_KINDS[rawType.toLowerCase()] : undefined;
  const explicitKind = normalizeAgentKind(input.kind ?? "");
  const kind = (explicitKind === "character" && entityType ? entityType : explicitKind) || entityType || "character";
  const agentType = entityType
    ? kind === "character" ? "supporting" : ["organization", "faction"].includes(kind) ? "faction_leader" : "background"
    : rawType;
  return { kind, agentType };
}
export function agentKindLabel(kind?: string): string {
  const k = normalizeAgentKind(kind ?? "");
  const labels: Record<string, string> = { character: "人物", organization: "组织", faction: "派系", artifact: "器物", ability: "能力", creature: "生物", concept: "概念", location: "地点", rule: "规则", event: "事件", resource: "资源" };
  return Object.hasOwn(labels, k) ? labels[k]! : (k || "人物/设定");
}
