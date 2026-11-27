import type { Locale } from "./index";
import type { AssetItem } from "../lib/api";

// Compatibility while an existing API process finishes its running deconstruction.
// New categories are rendered from displayName/displayKind, without updating this table.
const legacy: Record<string, Record<string, [string, string]>> = {
  "asset-field": {
    protagonistDebut: ["主角登场", "Protagonist debut"], powerSystem: ["力量体系", "Power system"],
    era: ["时代背景", "Era"], goldFinger: ["金手指", "Special advantage"],
    type: ["类型", "Type"], status: ["状态", "Status"], notes: ["补充说明", "Notes"],
  },
  "asset-kind": { "开篇观察": ["开篇观察", "Opening observations"], "章节观察": ["章节观察", "Chapter observations"] },
  "设定分类": {
    Character: ["角色", "Character"], Organization: ["势力", "Organization"],
    Location: ["地点", "Location"], Artifact: ["器物", "Artifact"], Rule: ["规则", "Rule"],
    Resource: ["资源", "Resource"], Concept: ["概念", "Concept"], Creature: ["生灵", "Creature"],
  },
  climax: { none: ["无爽点", "None"], small: ["小爽点", "Small"], medium: ["中爽点", "Medium"], large: ["大爽点", "Large"] },
  "情节节奏": { setup: ["铺垫", "Setup"], escalation: ["升级", "Escalation"], reversal: ["反转", "Reversal"],
    climax: ["高潮", "Climax"], payoff: ["兑现", "Payoff"], transition: ["过渡", "Transition"] },
};
const legacyKinds: Record<string, [string, string]> = {
  "asset-field": ["资产字段", "Asset field"], "asset-kind": ["资产类型", "Asset type"],
  "entity-kind": ["实体类型", "Entity type"], "outline-kind": ["大纲类型", "Outline type"],
  "设定分类": ["设定分类", "Setting type"], climax: ["爽点级别", "Climax level"], "情节节奏": ["情节节奏", "Narrative rhythm"],
};

/** Display names come from persisted discovery metadata, including newly created categories. */
export function writingKnowledgeLabels(item: Pick<AssetItem, "name" | "kind" | "displayName" | "displayKind">, locale: Locale) {
  const index = locale === "en" ? 1 : 0;
  const names = legacy[item.kind ?? ""];
  const oldName = names && Object.prototype.hasOwnProperty.call(names, item.name) ? names[item.name]?.[index] : undefined;
  return {
    name: item.displayName?.[locale] || oldName || item.name,
    kind: item.displayKind?.[locale] || legacyKinds[item.kind ?? ""]?.[index] || item.kind,
  };
}
