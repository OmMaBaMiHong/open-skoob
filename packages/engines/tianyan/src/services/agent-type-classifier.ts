import { normalizeAgentKind } from "@skoob/engine-contracts";
/**
 * 智能体类型配置与分类（P0-2）。
 *
 * 依据（tianyan-agent-types.md）：8 主类型 + 参与度权重 + 流派标签，配置化可新增。
 * 档案生成时按实体 type/name 关键词分类：势力→势力代表、角色含主角/反派词→
 * 主角/反派、媒体/修行者→对应类型、默认→舆情主体（低参与度）。
 */
export interface AgentTypeDef {
  readonly typeId: string;
  readonly zhLabel: string;
  /** 剧情参与度权重 10-100。 */
  readonly plotWeight: number;
  /** 行为倾向提示（舆情中怎么演）。 */
  readonly behaviorHint: string;
  /** 可叠加流派标签（气运之子/扮猪吃虎…，见 tianyan-agent-types.md）。 */
  readonly flowTags: ReadonlyArray<string>;
  /** 实体 type/name 关键词（命中即归此类，按顺序首个命中）。 */
  readonly keywords: ReadonlyArray<string>;
  /** 无命中时的默认类型。 */
  readonly isDefault?: boolean;
}

/** 配置化：新增类型 = 在此加一条（不写死代码逻辑）。 */
export const AGENT_TYPE_DEFS: ReadonlyArray<AgentTypeDef> = [
  {
    typeId: "protagonist", zhLabel: "主角型", plotWeight: 99,
    behaviorHint: "主动行动、带动舆论",
    flowTags: ["气运之子", "废材逆袭", "扮猪吃虎", "杀伐果断", "系统流", "重生流", "穿越流", "签到流", "苟道流", "无敌流", "暗黑流", "马甲流", "赘婿流", "兵王流", "经营流", "争霸流", "国运流", "直播流", "聊天群流", "卡牌流", "御兽流", "模拟器流"],
    keywords: ["主角", "男主", "女主", "主人公"],
  },
  {
    typeId: "antagonist", zhLabel: "反派/对立型", plotWeight: 90,
    behaviorHint: "压制主角、操纵舆论",
    flowTags: ["宿敌", "阴谋家", "势力大佬", "退婚流(前未婚妻)"],
    keywords: ["反派", "宿敌", "对立", "敌人", "仇家", "黑手"],
  },
  {
    typeId: "faction_leader", zhLabel: "势力代表型", plotWeight: 80,
    behaviorHint: "官方口径、资源动员",
    flowTags: ["商盟", "门派掌门", "家族族长", "政权首脑", "教会首领"],
    keywords: ["势力", "组织", "公司", "门派", "家族", "政权", "教会", "集团", "联盟"],
  },
  {
    typeId: "ally_mentor", zhLabel: "盟友/导师型", plotWeight: 70,
    behaviorHint: "支持主角、信息供给",
    flowTags: ["良师", "益友", "宗门长辈", "系统精灵"],
    keywords: ["导师", "师父", "盟友", "师兄", "师姐", "长老"],
  },
  {
    typeId: "supporting", zhLabel: "配角型", plotWeight: 55,
    behaviorHint: "参与非主导",
    flowTags: ["同门", "同学", "朋友", "爱慕者"],
    keywords: ["配角", "同门", "同学", "朋友", "师弟", "师妹", "室友"],
  },
  {
    typeId: "media", zhLabel: "媒体/播报型", plotWeight: 60,
    behaviorHint: "报道、放大事件",
    flowTags: ["记者", "主播", "爆料者", "辟谣者"],
    keywords: ["记者", "媒体", "主播", "爆料", "播报", "新闻"],
  },
  {
    typeId: "specialist", zhLabel: "特殊能力型", plotWeight: 60,
    behaviorHint: "展现能力、卷入冲突",
    flowTags: ["修行者", "异能者", "炼丹师", "炼器师", "阵法师", "御兽师", "刺客"],
    keywords: ["修士", "修行者", "异能", "炼丹", "炼器", "阵法", "御兽", "刺客", "血脉", "镇魂将", "觉醒"],
  },
  {
    typeId: "public", zhLabel: "舆情主体型", plotWeight: 15,
    behaviorHint: "围观、表态、跟风",
    flowTags: ["吃瓜群众", "水军", "粉丝", "苦主"],
    keywords: [],
    isDefault: true,
  },
  {
    typeId: "background", zhLabel: "背景/器物型", plotWeight: 20,
    behaviorHint: "低存在感、被卷入才表态",
    flowTags: ["术法", "器物", "概念", "地点", "规则"],
    keywords: [],
  },
];

/** 非角色实体类型(术法/器物/概念/规则/地点/事件):可生长为智能体,但默认低权重档。 */
export const NON_CHARACTER_ENTITY_TYPES: ReadonlySet<string> = new Set([
  "Ability", "Item", "Concept", "Rule", "Location", "Event",
]);

/**
 * 智能体类型 → emoji(唯一真相源——纯 UI 展示资源,不入图;数据权威在 AGENT_TYPE_DEFS)。
 * 前端卡片/服务端消息/配置中心统一从这里导入,不再各自维护。
 */
export const AGENT_TYPE_EMOJI: Readonly<Record<string, string>> = {
  protagonist: "🐕",
  antagonist: "🌑",
  faction_leader: "🏢",
  ally_mentor: "🛡",
  supporting: "👥",
  media: "🗞",
  specialist: "⚔️",
  public: "👤",
  background: "🔧",
};

/** 智能体类型 → 中文标签(从 AGENT_TYPE_DEFS 查;未知类型原样返回)。 */
export function agentTypeLabel(typeId: string): string {
  return AGENT_TYPE_DEFS.find((d) => d.typeId === typeId)?.zhLabel ?? typeId;
}

/** 智能体卡片字段英文键 → 中文别名(前端展示/Markdown 表格唯一真相源)。 */
export const AGENT_FIELD_LABELS: Readonly<Record<string, string>> = {
  name: "名字",
  agent_type: "分类",
  type: "分类",
  tier: "档位",
  persona: "人设",
  appearance: "外貌",
  bio: "简介",
  goal: "目标",
  conflict: "冲突线",
  abilities: "能力与资源",
  relationships: "关系",
  growth: "成长弧线",
  plot_weight: "剧情参与",
  plot_participation: "剧情参与",
  flow_tags: "流派标签",
  content: "完整档案",
  fromTemplate: "来源",
};

/** 字段中文别名(未知键原样返回)。 */
export function agentFieldLabel(field: string): string {
  return AGENT_FIELD_LABELS[field] ?? field;
}

export interface ClassifyResult {
  readonly agentType: string;
  readonly plotParticipation: number;
  readonly behaviorHint: string;
  readonly flowTags: ReadonlyArray<string>;
}

/**
 * 按实体 type/name 分类智能体。
 * 声明名单优先:实体名命中核心主角名单 → 直接归主角型(权重用声明值),
 * 不依赖关键词(萧炎/林动这类名字不再掉进配角/路人)。
 */
export function classifyAgentType(
  entity: { readonly type?: string; readonly name?: string },
  coreProtagonists?: ReadonlyArray<{ readonly name: string; readonly weight: number }>,
): ClassifyResult {
  const trimmedName = entity.name?.trim() ?? "";
  if (trimmedName) {
    const declared = coreProtagonists?.find((p) => p.name.trim() === trimmedName);
    if (declared) {
      return {
        agentType: "protagonist",
        plotParticipation: Math.max(1, Math.min(100, declared.weight)),
        behaviorHint: "主动行动、带动舆论",
        flowTags: [],
      };
    }
  }
  // 非角色实体(术法/器物/概念/规则/地点/事件):默认低权重档——它们是小说的一部分,
  // 能生长能发言,但戏份降权(主角名单优先于一切)。
  const type = normalizeAgentKind(entity.type ?? "");
  if (["ability", "artifact", "concept", "rule", "location", "event", "resource", "creature"].includes(type)) {
    const bg = AGENT_TYPE_DEFS.find((d) => d.typeId === "background")!;
    return {
      agentType: bg.typeId,
      plotParticipation: bg.plotWeight,
      behaviorHint: bg.behaviorHint,
      flowTags: bg.flowTags,
    };
  }
  // 人物/势力类型直接归位(不依赖名字关键词——「方雨晴」这类普通名不再掉进路人):
  // Character → 配角(名字命中主角/反派关键词时升级);Organization → 势力代表。
  if (type === "character") {
    const nameHaystack = trimmedName.toLowerCase();
    const protagonistDef = AGENT_TYPE_DEFS.find((d) => d.typeId === "protagonist")!;
    if (protagonistDef.keywords.some((k) => nameHaystack.includes(k.toLowerCase()))) {
      return { agentType: protagonistDef.typeId, plotParticipation: protagonistDef.plotWeight, behaviorHint: protagonistDef.behaviorHint, flowTags: protagonistDef.flowTags };
    }
    const antagonistDef = AGENT_TYPE_DEFS.find((d) => d.typeId === "antagonist")!;
    if (antagonistDef.keywords.some((k) => nameHaystack.includes(k.toLowerCase()))) {
      return { agentType: antagonistDef.typeId, plotParticipation: antagonistDef.plotWeight, behaviorHint: antagonistDef.behaviorHint, flowTags: antagonistDef.flowTags };
    }
    // 职业身份明确的人物（记者/主播、修士/异能者）按身份归类，比笼统的配角更贴戏份。
    for (const typeId of ["media", "specialist"] as const) {
      const def = AGENT_TYPE_DEFS.find((d) => d.typeId === typeId)!;
      if (def.keywords.some((k) => nameHaystack.includes(k.toLowerCase()))) {
        return { agentType: def.typeId, plotParticipation: def.plotWeight, behaviorHint: def.behaviorHint, flowTags: def.flowTags };
      }
    }
    const supportingDef = AGENT_TYPE_DEFS.find((d) => d.typeId === "supporting")!;
    return { agentType: supportingDef.typeId, plotParticipation: supportingDef.plotWeight, behaviorHint: supportingDef.behaviorHint, flowTags: supportingDef.flowTags };
  }
  if (type === "organization" || type === "faction") {
    const factionDef = AGENT_TYPE_DEFS.find((d) => d.typeId === "faction_leader")!;
    return { agentType: factionDef.typeId, plotParticipation: factionDef.plotWeight, behaviorHint: factionDef.behaviorHint, flowTags: factionDef.flowTags };
  }
  const haystack = `${entity.type ?? ""} ${entity.name ?? ""}`.toLowerCase();
  for (const def of AGENT_TYPE_DEFS) {
    if (def.isDefault) continue;
    if (def.keywords.some((k) => haystack.includes(k.toLowerCase()))) {
      return {
        agentType: def.typeId,
        plotParticipation: def.plotWeight,
        behaviorHint: def.behaviorHint,
        flowTags: def.flowTags,
      };
    }
  }
  const fallback = AGENT_TYPE_DEFS.find((d) => d.isDefault)!;
  return {
    agentType: fallback.typeId,
    plotParticipation: fallback.plotWeight,
    behaviorHint: fallback.behaviorHint,
    flowTags: fallback.flowTags,
  };
}

/** 异能元素分支（tianyan-agent-types.md §6.2）。 */
export const ELEMENT_ABILITIES: ReadonlyArray<{ key: string; label: string }> = [
  { key: "火", label: "火系异能" },
  { key: "水", label: "水系异能" },
  { key: "风", label: "风系异能" },
  { key: "雷", label: "雷系异能" },
  { key: "土", label: "土系异能" },
  { key: "冰", label: "冰系异能" },
  { key: "空间", label: "空间系异能" },
  { key: "时间", label: "时间系异能" },
  { key: "精神", label: "精神系异能" },
  { key: "念力", label: "念力系异能" },
  { key: "治愈", label: "治愈系异能" },
  { key: "毒", label: "毒系异能" },
];

/** 修行分支（tianyan-agent-types.md §6.2）。 */
export const CULTIVATION_ABILITIES: ReadonlyArray<{ key: string; label: string }> = [
  { key: "剑修", label: "剑修" },
  { key: "丹修", label: "丹修" },
  { key: "符修", label: "符修" },
  { key: "阵修", label: "阵修" },
  { key: "体修", label: "体修" },
  { key: "气修", label: "气修" },
  { key: "鬼道", label: "鬼道" },
  { key: "魔修", label: "魔修" },
  { key: "佛修", label: "佛修" },
  { key: "科技修仙", label: "科技修仙" },
];

/** 次类型关键词（多身份：修行者+网红、势力+媒体）。 */
export const SECONDARY_KEYWORDS: ReadonlyArray<{ key: string; typeId: string }> = [
  { key: "主播", typeId: "media" },
  { key: "网红", typeId: "media" },
  { key: "直播", typeId: "media" },
  { key: "账号", typeId: "media" },
  { key: "官方", typeId: "media" },
  { key: "记者", typeId: "media" },
  { key: "导师", typeId: "ally_mentor" },
  { key: "师父", typeId: "ally_mentor" },
];

function attributeText(entity: { readonly attributes?: Readonly<Record<string, unknown>> }): string {
  const attrs = entity.attributes ?? {};
  return Object.values(attrs)
    .filter((v): v is string => typeof v === "string")
    .join(" ");
}

/**
 * P1-16:从实体 attributes + name 提取能力（异能元素/修行分支），多能力组合。
 */
export function detectAbilities(entity: { readonly type?: string; readonly name?: string; readonly attributes?: Readonly<Record<string, unknown>> }): string[] {
  const haystack = `${entity.name ?? ""} ${attributeText(entity)}`.toLowerCase();
  const found: string[] = [];
  for (const { key, label } of ELEMENT_ABILITIES) {
    if (haystack.includes(key.toLowerCase()) && !found.includes(label)) found.push(label);
  }
  for (const { key, label } of CULTIVATION_ABILITIES) {
    if (haystack.includes(key.toLowerCase()) && !found.includes(label)) found.push(label);
  }
  return found;
}

/**
 * P1-16:从实体 name/attributes 提取次类型（多身份：修行者+网红等）。
 * 主类型仍由 classifyAgentType 决定,次类型叠加。
 */
export function detectSecondaryTypes(entity: { readonly type?: string; readonly name?: string; readonly attributes?: Readonly<Record<string, unknown>> }): string[] {
  const haystack = `${entity.type ?? ""} ${entity.name ?? ""} ${attributeText(entity)}`.toLowerCase();
  const found: string[] = [];
  for (const { key, typeId } of SECONDARY_KEYWORDS) {
    if (haystack.includes(key.toLowerCase()) && !found.includes(typeId)) found.push(typeId);
  }
  return found;
}
