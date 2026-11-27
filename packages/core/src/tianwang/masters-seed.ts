/**
 * 拆书受控词表的**内置种子**。
 *
 * 这些常量以前就是受控词表本身；现在词表活在库里（见 `vocabulary.ts`），
 * 它们降级为「首次启动往库里种什么」——跟内置技能、拆书专家团同一路数。
 * 运行时要拿当前词表请用 `currentVocabulary()`，不要直接读这里：
 * 直接读到的是出厂值，看不见运营后来加的类型。
 *
 * 单独成文件是为了断开循环依赖：`masters.ts` 要用 `vocabulary.ts` 归一，
 * 而 `vocabulary.ts` 要用这里的种子。
 *
 * ## 这是小说本体的唯一真相源
 *
 * 天衍引擎（`@skoob/tianyan`）曾经自己维护一份同名的 `NOVEL_ENTITY_TYPES` /
 * `NOVEL_RELATION_TYPES`，内容却不一样（实体 10 类、关系 10 类）。同名不同义，
 * 而且在真实运行里已经造成数据丢失：
 *
 *   - 那边的关系类型有 7 类（BELONGS_TO / PARTICIPATED_IN / OPPOSES / CAUSED /
 *     AFFECTS / KNOWS / CREATED）不在这里的受控表内，`graph-builder` 写边时
 *     按这里的白名单校验，于是那 7 类边被**静默跳过**；
 *   - 那边的实体类型（Faction / Item / Ability / Event）其实正是这里归一词表
 *     里被当成「自由写法」翻译掉的那些词——faction→Organization、item→Artifact、
 *     ability→Rule。两份表是同一件事的两端，不该并列存在。
 *
 * 现在天衍那份改为从这里派生。**新增类型请改库**（`deconstruction_vocabulary`，
 * 一张表靠 `kind` 区分实体与关系），这里只是出厂种子。
 */
import { RELATION_CATEGORIES } from "./relation-categories.js";

/**
 * 实体受控词表。
 *
 * `attributes` 是抽取时的字段提示（喂给 NER / 本体生成的提示词），
 * 从天衍引擎那份**重复的**本体里并过来的——那边原本自己维护一套 10 类，
 * 与这里同名不同义，详见本文件顶部的说明。
 */
export const NOVEL_ENTITY_TYPES = [
  { name: "Character", zh: "角色", description: "有意志、会行动的个体",
    attributes: ["role", "background", "personality"],
    lexicon: ["person", "people", "npc", "hero", "protagonist", "人物", "角色"]  },
  { name: "Organization", zh: "势力", description: "门派/宗门/国家/组织",
    attributes: ["type", "scale", "influence"],
    lexicon: ["faction", "group", "clan", "family", "sect", "guild", "force", "party", "势力", "组织", "家族", "门派"]  },
  { name: "Location", zh: "地点", description: "地理或空间场所",
    attributes: ["region", "significance"],
    lexicon: ["place", "region", "area", "city", "building", "地点", "场景", "地方"]  },
  { name: "Artifact", zh: "器物", description: "法宝/兵器/典籍等关键物品",
    attributes: ["origin", "power", "owner"],
    lexicon: ["item", "object", "weapon", "treasure", "equipment", "物品", "道具", "器物", "法宝"]  },
  { name: "Rule", zh: "规则", description: "世界运行的硬规则与体系",
    attributes: ["scope", "enforcement", "prohibition", "loophole", "consequence"],
    lexicon: ["law", "system", "skill", "ability", "power", "technique", "规则", "功法", "能力", "制度"]  },
  { name: "Resource", zh: "资源", description: "可积累、可交换的东西",
    attributes: [],
    lexicon: ["currency", "money", "material", "资源", "货币", "材料"]  },
  { name: "Concept", zh: "概念", description: "境界/称号/事件等抽象实体",
    attributes: ["domain", "implications"],
    lexicon: ["concept", "event", "realm", "title", "state", "概念", "事件", "境界", "称号", "状态", "体系", "阶段"]  },
] as const;

/**
 * 关系类型 = 固定的关系类别（见 `relation-categories.ts`），不再是可增长的词表。
 * 这里保留旧名字，给还在读 `NOVEL_RELATION_TYPES` 的调用方一个同形的视图。
 */
export const NOVEL_RELATION_TYPES = RELATION_CATEGORIES.map((c) => ({
  name: c.code, zh: c.zh, description: c.description, lexicon: [...c.examples],
}));

/**
 * 实体类型名 —— **从 `NOVEL_ENTITY_TYPES` 派生，不再手抄一份。**
 *
 * 这里原来是独立写死的六个名字，比 `NOVEL_ENTITY_TYPES` 少一个 `Concept`。
 * 后果是：图谱本体投影按 7 类种（`NOVEL_ENTITY_TYPES`），归一只认 6 类
 * （这里），模型写 `Concept` 时归一返回 undefined。同一个包里两份实体清单，
 * 跟天衍那份重复本体是同一个错，只是小一号。
 */
export const ENTITY_TYPE_NAMES = NOVEL_ENTITY_TYPES.map((t) => t.name) as ReadonlyArray<
  (typeof NOVEL_ENTITY_TYPES)[number]["name"]
>;
export type EntityTypeName = (typeof NOVEL_ENTITY_TYPES)[number]["name"];
