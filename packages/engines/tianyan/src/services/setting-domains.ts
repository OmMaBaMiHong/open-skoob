/**
 * 统一设定模型 —— 设定域(Domain)定义与映射。
 *
 * 设计(方案 A+B 确认):
 * - 所有设定(流派/种族/力量/功法/职业/器物/势力/地点/事件/概念/系统)统一为
 *   Setting 节点存图谱(单一事实源),分类模板(AgentTemplate)也注册进图谱。
 * - 智能体分类 = 设定域 × 形态(实体/类别/规则)——一套底层,三套旧分类
 *   (智能体分类/智能体/拆书资产/本体类型)全部映射到这里。
 * - 14 大域种族框架不是最终,拆书/作者可新增——字段结构固定,分类可扩展。
 */

/** 统一设定域(可扩展:拆书发现新分类时按此结构新增)。 */
export type SettingDomain =
  | "genre"        // 流派(世界观/价值取向)
  | "race"         // 种族(生物——14 大域细化)
  | "force"        // 力量体系(境界/能量/法则)
  | "skill"        // 功法术法(功法/神通/技能/咒术)
  | "profession"   // 职业序列(转职/职业)
  | "artifact"     // 器物(法宝/武器/封印物/资源/药剂)
  | "faction"      // 势力(宗门/教派/国家/公司/组织)
  | "location"     // 地点(地图/秘境/位面)
  | "event"        // 事件(事件/劫难/战争)
  | "concept"      // 概念(法则/契约/体系)
  | "system";      // 系统(金手指/主神空间)

/** 设定形态:实体=可成为智能体;类别=派生源(种族/职业/系列);规则=不派生。 */
export type SettingForm = "entity" | "category" | "rule";

/** 种族大域框架(14 大域 + 扩展;每个大域含常见种族,可继续新增)。 */
export const RACE_DOMAINS: ReadonlyArray<{ readonly domain: string; readonly label: string; readonly races: ReadonlyArray<string> }> = [
  { domain: "humanoid", label: "类人域", races: ["人类", "精灵(木/日/月/暗/血/海/高等)", "矮人(山丘/洞穴)", "兽人(强兽人/哥布林/食人魔/半人马/牛头人)", "巨人", "侏儒", "龙裔"] },
  { domain: "aberration", label: "异怪域", races: ["妖怪", "妖精", "异怪", "泥怪", "龙族(巨龙/元素龙)"] },
  { domain: "undead", label: "亡灵域", races: ["骷髅", "僵尸", "鬼魂", "石像鬼", "尸巫", "血族(吸血鬼十三氏族)"] },
  { domain: "elemental", label: "元素域", races: ["元素灵", "元素人", "元素兽", "火焰生命", "冰霜生命"] },
  { domain: "construct", label: "傀儡域", races: ["石傀儡", "木傀儡", "钢傀儡", "魔能机械"] },
  { domain: "energy", label: "能量域", races: ["能量生命(烟雾/潮汐/月光/幻影/奥能/念力)"] },
  { domain: "spirit", label: "精神域", races: ["魂体", "幻想生命", "分神", "自然之灵"] },
  { domain: "void", label: "虚空域", races: ["虚空行者", "虚空吞噬者", "无面者"] },
  { domain: "celestial", label: "神造域", races: ["天使(九阶:炽天使/智天使/座天使…)", "堕天使", "神卫", "神族"] },
  { domain: "divine", label: "神灵域", races: ["真神", "冥神", "狱神", "巫神", "仙神"] },
  { domain: "abyssal", label: "深渊域", races: ["深渊恶魔", "深渊噩梦", "魔鬼(守序邪恶)"] },
  { domain: "old-god", label: "旧神域", races: ["外神", "上古之神", "旧日支配者", "诡物"] },
  { domain: "primordial", label: "本源域", races: ["界灵", "记录者", "守护者", "管理者"] },
  { domain: "transcendent", label: "超维域", races: ["创世神", "永恒法则", "跨界行者", "穿越者"] },
  { domain: "beast", label: "妖兽域", races: ["妖族(狐妖/蛇妖/狼妖)", "魔兽", "凶兽", "海族(鱼人族)", "虫族(螳螂族/蜂族)", "鸟族"] },
  { domain: "dragon", label: "龙族域", races: ["龙族(五色龙/元素龙/虚空龙)", "亚龙", "龙人"] },
];

/** 统一设定域的中文名(图谱 Setting 节点 label 用)。 */
export const SETTING_DOMAIN_LABELS: Readonly<Record<SettingDomain, string>> = {
  genre: "流派",
  race: "种族",
  force: "力量体系",
  skill: "功法术法",
  profession: "职业序列",
  artifact: "器物",
  faction: "势力",
  location: "地点",
  event: "事件",
  concept: "概念",
  system: "系统",
};

/**
 * 旧分类 → 统一设定域 映射(三套旧分类全部锚定到统一底层):
 * - 智能体分类(agent-template id) → 设定域
 * - 智能体分类(CharacterKind) → 设定域
 * - 拆书资产类型(TianwangDomainAssetType) → 设定域
 * - 本体类型(ontology EntityType) → 设定域(按关键词匹配)
 */

/** 智能体分类 → 设定域。 */
export const AGENT_TEMPLATE_TO_DOMAIN: Readonly<Record<string, SettingDomain>> = {
  person: "race",
  creature: "race",
  deity: "race",
  faction: "faction",
  profession: "profession",
  artifact: "artifact",
  ability: "skill",
  concept: "concept",
  location: "location",
};

/** 智能体分类 → 设定域。 */
export const CHARACTER_KIND_TO_DOMAIN: Readonly<Record<string, SettingDomain>> = {
  character: "race",
  organization: "faction",
  faction: "faction",
  artifact: "artifact",
  ability: "skill",
  creature: "race",
  concept: "concept",
};

/** 拆书资产类型 → 设定域。 */
export const ASSET_TYPE_TO_DOMAIN: Readonly<Record<string, SettingDomain>> = {
  character: "race",
  faction: "faction",
  location: "location",
  artifact: "artifact",
  ability: "skill",
  bloodline: "race",
  rule: "concept",
  resource: "artifact",
  relation: "concept",
  timeline: "event",
};

/** 实体 type 名 → 设定域(本体类型规范化)。 */
export const ENTITY_TYPE_TO_DOMAIN: Readonly<Record<string, SettingDomain>> = {
  人类: "race",
  鬼物: "race",
  神祇: "race",
  势力: "faction",
  职业: "profession",
  物品: "artifact",
  能力: "skill",
  概念: "concept",
  地点: "location",
  事件: "event",
  系统: "system",
};

/** 本体类型关键词 → 设定域(ontology EntityType 规范化——人类个体→race 等)。 */
export function entityTypeToDomain(name: string): SettingDomain {
  const hit = ENTITY_TYPE_TO_DOMAIN[name.trim()];
  if (hit) return hit;
  const n = name.trim();
  if (/(人|鬼|妖|神|魔|兽|灵|族|血族|天使|恶魔|精灵|龙|亡)/.test(n)) return "race";
  if (/(宗|门|教|会|公司|局|组织|势力|殿|盟|国|网|家|族)/.test(n)) return "faction";
  if (/(职业|序列|师|将|使|匠)/.test(n)) return "profession";
  if (/(器|宝|物|武|药|装|甲|符|印|封)/.test(n)) return "artifact";
  if (/(术|法|功|技|能|血脉|修炼|法则|能力|蛊|经|咒)/.test(n)) return "skill";
  if (/(地点|地图|域|城|遗迹|秘境|山|河|海|位面)/.test(n)) return "location";
  if (/(事件|劫|战争|灾|难)/.test(n)) return "event";
  if (/(系统|金手指|主神)/.test(n)) return "system";
  return "concept";
}
