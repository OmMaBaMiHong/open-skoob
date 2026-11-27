/**
 * 关系类别 —— 封闭、固定、由产品定，模型不能新增。
 *
 * ## 为什么是封闭的
 *
 * 上一代做法让模型把新说法「提升」成全站共享的新类型：拆 3 本书，关系类型
 * 从 16 个涨到 248 个，另有 555 个候选，大半是「询问」「提及」「进入」「病故」
 * 这类一次性动作。书越多表越大，提示词随之膨胀，模型更爱挑动词类型——正反馈。
 *
 * 业界做法是两层（Graphiti、LangChain strict schema、EDC、Wikidata 人工提案）：
 *   · 上层：少量人工审定的类别，一百万本书也是这几行；
 *   · 下层：原词、原文依据、向量都保留，细节与题材味道（道侣、份位）活在这一层。
 *
 * 类别骨架取自文学人物关系的现成分类——Bamman 2015（家庭/社交/职业，
 * 朋友/敌人/恋人/师生/主仆…）与 NCRE 2025 中文武侠小说（立场 友/中/敌 ×
 * 类型 亲缘/从属/其他），再补上网文常用的同门、成员、持有、位于。
 *
 * ## 关系 ≠ 事件
 *
 * 「击杀」「询问」「前往」「救了一次」是发生过的事，不是两者之间持续存在的关系。
 * 事件记成所在关系边上的事实（带章节），不成为类型；一对实体之间只有事件时，
 * 落在「其他关联」边上，事实照样完整。
 *
 * 加新类别是产品决定：改这里、发版。「其他关联」里的原词定期离线聚类，
 * 人工看过、确有必要才加——不让模型在拆书途中往全站词表里写。
 */

export type RelationPolarity = "friendly" | "neutral" | "hostile";

export interface RelationCategory {
  /** 边标签，拼进 Cypher —— 必须满足 RELATION_TYPE_NAME_RE。 */
  readonly code: string;
  readonly zh: string;
  readonly description: string;
  /** 对称关系按端点排序去重（A 结盟 B 与 B 结盟 A 是同一条）。 */
  readonly symmetric: boolean;
  /** 未给立场时的默认值。 */
  readonly polarity: RelationPolarity;
  /** 写进抽取提示词的典型原词，帮模型对齐边界；完整词库另见 relation-lexicon。 */
  readonly examples: readonly string[];
}

export const RELATED_TO = "RELATED_TO";

export const RELATION_CATEGORIES: readonly RelationCategory[] = [
  { code: "KIN_OF", zh: "亲属", symmetric: true, polarity: "neutral",
    description: "血缘、宗族、姻亲与结义（父母子女、兄弟姐妹、叔伯舅姑、义父义子、结拜）",
    examples: ["父子", "兄妹", "叔侄", "姻亲", "结拜兄弟"] },
  { code: "LOVES", zh: "婚恋", symmetric: false, polarity: "friendly",
    description: "爱慕、恋人、婚配、道侣、婚约（A 对 B；双向时两个方向各记一条）",
    examples: ["爱慕", "恋人", "夫妻", "道侣", "未婚妻"] },
  { code: "MENTORS", zh: "师徒", symmetric: false, polarity: "friendly",
    description: "传道授业，方向为 师父 → 徒弟（师尊、授业恩师、指点传功）",
    examples: ["师父", "师尊", "收徒", "传授"] },
  { code: "FELLOW_OF", zh: "同门", symmetric: true, polarity: "neutral",
    description: "同一师门、宗门或学堂的平辈（师兄弟、同窗、同僚）",
    examples: ["师兄", "师妹", "同门", "同窗"] },
  { code: "SUBORDINATE_TO", zh: "从属", symmetric: false, polarity: "neutral",
    description: "人对人的上下级、主仆、效忠，方向为 下级 → 上级",
    examples: ["属下", "主仆", "效忠", "侍女", "护法"] },
  { code: "MEMBER_OF", zh: "成员", symmetric: false, polarity: "neutral",
    description: "个人对组织/势力/宗门/家族的归属，方向为 成员 → 组织",
    examples: ["加入", "弟子", "宗门长老", "出身"] },
  { code: "ALLIED_WITH", zh: "同盟", symmetric: true, polarity: "friendly",
    description: "为共同目标结成的联盟或合作阵营（不是一次帮忙）",
    examples: ["结盟", "同盟", "联手", "缔约"] },
  { code: "FRIEND_OF", zh: "朋友", symmetric: true, polarity: "friendly",
    description: "友谊、知己、交好（不据此推断结盟）",
    examples: ["好友", "知己", "至交"] },
  { code: "HOSTILE_TO", zh: "敌对", symmetric: true, polarity: "hostile",
    description: "仇怨、宿敌、竞争对手、立场对立",
    examples: ["仇人", "宿敌", "对手", "敌对"] },
  { code: "TRADES_WITH", zh: "交易", symmetric: true, polarity: "neutral",
    description: "持续的买卖、雇佣、利益往来（一次购买是事件，不是关系）",
    examples: ["生意伙伴", "雇佣", "供货"] },
  { code: "EXPLOITS", zh: "利用", symmetric: false, polarity: "hostile",
    description: "单方面操控、胁迫、要挟、借势，方向为 利用者 → 被利用者",
    examples: ["操控", "胁迫", "要挟", "控制"] },
  { code: "OWNS", zh: "持有", symmetric: false, polarity: "neutral",
    description: "拥有或掌控器物、功法、资源、领地、契约兽，方向为 持有者 → 被持有物",
    examples: ["持有", "掌控", "契约", "本命法宝"] },
  { code: "LOCATED_IN", zh: "位于", symmetric: false, polarity: "neutral",
    description: "身处、居住、驻守、坐落于某地点，方向为 实体 → 地点",
    examples: ["居住", "驻守", "坐落", "隐居"] },
  { code: RELATED_TO, zh: "其他关联", symmetric: false, polarity: "neutral",
    description: "确有持续联系但不属于以上任何一类；原词与依据完整保留",
    examples: ["关联"] },
];

const byCode = new Map(RELATION_CATEGORIES.map((c) => [c.code, c]));
const byZh = new Map(RELATION_CATEGORIES.map((c) => [c.zh, c]));

export function relationCategory(code: string | undefined): RelationCategory | undefined {
  if (!code) return undefined;
  return byCode.get(code.trim().toUpperCase()) ?? byZh.get(code.trim());
}

/** 只认英文编码——它会被拼进 Cypher 边标签，中文名只用于归类，不算合法编码。 */
export function isRelationCategory(code: string | undefined): boolean {
  return !!code && byCode.has(code.trim());
}

export const RELATION_CATEGORY_ZH: Readonly<Record<string, string>> =
  Object.fromEntries(RELATION_CATEGORIES.map((c) => [c.code, c.zh]));

export function normalizePolarity(value: unknown, fallback: RelationPolarity = "neutral"): RelationPolarity {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (["friendly", "友好", "友", "positive", "正"].includes(text)) return "friendly";
  if (["hostile", "敌对", "敌", "negative", "负"].includes(text)) return "hostile";
  if (["neutral", "中立", "中"].includes(text)) return "neutral";
  return fallback;
}

/** 抽取提示词里的类别清单。 */
export function relationCategoryPromptDoc(): string {
  return RELATION_CATEGORIES
    .map((c) => `- \`${c.code}\`（${c.zh}）：${c.description}。例：${c.examples.join("、")}`)
    .join("\n");
}
