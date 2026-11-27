import { currentVocabulary } from "@skoob/core";

type Label = { code: string; zh: string; en: string };
const entries = (values: Record<string, [string, string]>): Label[] =>
  Object.entries(values).map(([code, [zh, en]]) => ({ code, zh, en }));

// Compatibility for existing records. New discoveries carry displayLabels in the model output.
const dimensions = entries({
  "asset-field": ["资产字段", "Asset field"], "asset-kind": ["资产类型", "Asset type"],
  "setting-type": ["设定分类", "Setting type"], "entity-kind": ["实体类型", "Entity type"],
  "outline-kind": ["大纲类型", "Outline type"], genre: ["题材", "Genre"], subgenre: ["细分题材", "Subgenre"],
  hook: ["钩子写法", "Hook"], rhythm: ["情节节奏", "Narrative rhythm"], climax: ["爽点级别", "Climax level"],
  relationship: ["关系模式", "Relationship"], "style:perspective": ["叙事人称", "Perspective"],
  "style:narrativeDistance": ["叙事距离", "Narrative distance"],
  "style:proseRhythm": ["语言节奏", "Prose rhythm"], "style:dialogueDensity": ["对话密度", "Dialogue density"],
});
/** 受控实体类型的标签取**当前**词表，与 relationship 维度同理（见下方 relationshipLabels）。 */
const controlledEntityLabels = (): Label[] =>
  currentVocabulary().entities.map(v => ({ code: v.name, zh: v.zh, en: v.name }));

/** 兼容存量记录里出现过的旧编码；新发现的分类由模型在 displayLabels 里自带。 */
const legacyEntityLabels = [
  ...entries({ Creature: ["生灵", "Creature"], Event: ["事件", "Event"], Ability: ["能力", "Ability"],
    Profession: ["职业", "Profession"], Faction: ["势力", "Faction"], Person: ["人物", "Person"],
    protagonist: ["主角", "Protagonist"], antagonist: ["反派", "Antagonist"], ally: ["盟友", "Ally"],
    supporting: ["配角", "Supporting character"], background: ["背景角色", "Background character"] }),
];
const labels: Record<string, Label[]> = {
  "asset-field": entries({
    protagonistDebut: ["主角登场", "Protagonist debut"], powerSystem: ["力量体系", "Power system"],
    era: ["时代背景", "Era"], goldFinger: ["金手指", "Special advantage"], notes: ["补充说明", "Notes"],
    type: ["类型", "Type"], status: ["状态", "Status"], tier: ["角色层级", "Role tier"],
    genre: ["题材", "Genre"], subGenre: ["细分题材", "Subgenre"], style: ["文风", "Style"],
    summary: ["摘要", "Summary"], title: ["标题", "Title"], events: ["关键事件", "Events"],
    stateChanges: ["状态变化", "State changes"], purpose: ["章节目的", "Chapter purpose"],
    nextChapterBridge: ["衔接下一章", "Next chapter bridge"], hooks: ["悬念钩子", "Hooks"],
    readerRewards: ["读者回报", "Reader rewards"], rhythmPosition: ["情节节奏", "Narrative rhythm"],
    appearances: ["出场实体", "Appearances"], hookType: ["钩子类型", "Hook type"],
    climaxLevel: ["爽点级别", "Climax level"], place: ["场景", "Location"], timeJump: ["时间跳跃", "Time jump"],
    foreshadow: ["伏笔", "Foreshadowing"], emotion: ["情绪", "Emotion"],
    name: ["名称", "Name"], persona: ["人设", "Persona"], appearance: ["外貌", "Appearance"],
    bio: ["人物简介", "Biography"], goal: ["目标", "Goal"], conflict: ["冲突", "Conflict"],
    abilities: ["能力", "Abilities"], relationships: ["关系", "Relationships"], growth: ["成长轨迹", "Growth"],
    plotWeight: ["剧情权重", "Plot weight"], flowTags: ["流派标签", "Flow tags"],
    chapterStart: ["起始章节", "Start chapter"], chapterEnd: ["结束章节", "End chapter"],
    pressure: ["压力", "Pressure"], reversal: ["反转", "Reversal"], payoff: ["兑现", "Payoff"],
  }),
  "asset-kind": entries({
    "开篇观察": ["开篇观察", "Opening observations"], "章节观察": ["章节观察", "Chapter observations"],
    cycle: ["循环简报", "Cycle brief"], volume: ["卷纲", "Volume outline"], worldview: ["世界观", "Worldview"],
  }),
  climax: entries({ none: ["无爽点", "None"], small: ["小爽点", "Small"], medium: ["中爽点", "Medium"], large: ["大爽点", "Large"] }),
  rhythm: entries({ setup: ["铺垫", "Setup"], escalation: ["升级", "Escalation"], reversal: ["反转", "Reversal"],
    climax: ["高潮", "Climax"], payoff: ["兑现", "Payoff"], transition: ["过渡", "Transition"] }),
  hook: entries({ suspense: ["悬念式", "Suspense"], reversal: ["反转式", "Reversal"],
    emotion: ["情绪炸弹式", "Emotional hook"], information: ["信息投放式", "Information reveal"],
    none: ["无", "None"], "设定钩子": ["设定钩子", "Worldbuilding hook"] }),
};

/**
 * 关系维度的标签取**当前**受控词表，不能在模块加载时定死。
 *
 * 词表活在库里，运营新增一类关系之后，它的中英文展示名要立刻能查到；
 * 写成 const 的话这个进程要等重启才认得新类型。
 */
const relationshipLabels = (): Label[] => currentVocabulary().relations
  .map(v => ({ code: v.name, zh: v.zh, en: v.name.toLowerCase().replaceAll("_", " ") }));

/**
 * 三个维度的标签来自**当前**受控词表，不能在模块加载时定死：
 * 词表活在库里，运营新增一类之后展示名要立刻能查到。
 * 实体两个维度再拼上存量旧编码兜底。
 */
const labelsFor = (dimension: string): Label[] | undefined => {
  if (dimension === "relationship") return relationshipLabels();
  if (dimension === "setting-type" || dimension === "entity-kind") {
    return [...controlledEntityLabels(), ...legacyEntityLabels];
  }
  return labels[dimension];
};

/** 拆书大类编码 → 中文展示。开卷师写进 Graph.genre 的枚举；原始题材（genre_label）优先于它展示。 */
export const DECONSTRUCTION_GENRE_ZH: Readonly<Record<string, string>> = {
  xianxia: "仙侠", xuanhuan: "玄幻", wuxia: "武侠", urban: "都市",
  scifi: "科幻", history: "历史", fantasy: "奇幻", romance: "言情",
  suspense: "悬疑", game: "游戏", infinite: "无限流", other: "其他",
};

/** 早年资产登记把版权枚举塞进了 asset.tags（书目卡原样透传展示），洗标签时剔掉。 */
export const ASSET_LICENSE_TAG_VALUES: ReadonlySet<string> =
  new Set(["research-only", "licensed", "owned", "public-domain"]);

/** 书目卡的题材标签：[大类中文, 细分]，细分与大类重复只留一个；图谱没判出题材时为空数组。 */
export function genreDisplayTags(genre: unknown, genreLabel: unknown, subGenre: unknown): string[] {
  const s = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const major = s(genreLabel) || DECONSTRUCTION_GENRE_ZH[s(genre)] || s(genre);
  const sub = s(subGenre);
  return [...new Set([major, sub].filter(Boolean))];
}

const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;
const matches = (entry: Label, value: string) => [entry.code, entry.zh, entry.en].some(v => v.toLowerCase() === value.toLowerCase());

/** Optional presentation metadata, never an extraction gate or a reason to retry a model. */
export function writingLabelMetadata(dimension: string, label: string, displayLabels?: unknown) {
  const supplied = Array.isArray(displayLabels) ? displayLabels.find(value => value && typeof value === "object"
    && value.dimension === dimension && [value.code, value.zh, value.en].some(v => text(v) === label)) : undefined;
  const builtin = labelsFor(dimension)?.find(entry => matches(entry, label));
  const kind = dimensions.find(entry => entry.code === dimension);
  return {
    labelCode: text(supplied?.code) ?? builtin?.code ?? null,
    labelZh: text(supplied?.zh) ?? builtin?.zh ?? null,
    labelEn: text(supplied?.en) ?? builtin?.en ?? null,
    dimensionZh: kind?.zh ?? dimension,
    dimensionEn: kind?.en ?? dimension,
  };
}

export function assetDisplayLabels(row: Record<string, unknown>) {
  const name = String(row.label ?? "");
  const dimension = String(row.dimension ?? "");
  const fallback = writingLabelMetadata(dimension, name);
  return {
    labelCode: text(row.labelCode) ?? fallback.labelCode ?? name,
    dimension,
    displayName: { zh: text(row.labelZh) ?? fallback.labelZh ?? name, en: text(row.labelEn) ?? fallback.labelEn ?? name },
    displayKind: { zh: text(row.dimensionZh) ?? fallback.dimensionZh, en: text(row.dimensionEn) ?? fallback.dimensionEn },
  };
}
