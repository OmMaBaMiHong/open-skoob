/**
 * 小说本体 —— **从拆书受控词表派生，这里不再自己维护一份。**
 *
 * ## 为什么改
 *
 * 这个文件原来自己定义了 `NOVEL_ENTITY_TYPES`（10 类）与 `NOVEL_RELATION_TYPES`
 * （10 类），与 `@skoob/core` 里同名的受控词表**同名不同义**。两份并列的代价
 * 在真实运行里已经付过：
 *
 *   - 本包的 `graph-builder.ts` 写关系边时，按 **core 那份**做白名单校验。
 *     而 NER 按 **这份** 抽取，于是 `BELONGS_TO` / `PARTICIPATED_IN` / `OPPOSES` /
 *     `CAUSED` / `AFFECTS` / `KNOWS` / `CREATED` 这 7 类边，抽出来了、也通过了
 *     本包的校验，最后在写图谱那一步被**静默跳过**。10 类里丢 7 类。
 *   - 这份的实体类型 `Faction` / `Item` / `Ability` / `Event`，恰恰是 core 归一
 *     词表里被当成「自由写法」翻译掉的那些词（faction→Organization、
 *     item→Artifact、ability→Rule）。两份表是同一件事的两端，不该并列存在。
 *
 * ## 现在的形状
 *
 * 受控词表活在库里（`deconstruction_vocabulary`，一张表靠 `kind` 区分），
 * core 的 `currentVocabulary()` 是唯一读取口。所以这里导出的是**函数**而不是常量：
 * 常量会在模块加载那一刻定死，运营在后台新增一类，本进程要等重启才认得。
 *
 * 新增类型请改库，不要在这里加。
 */
import { currentVocabulary } from "@skoob/core";

export interface NovelEntityTypeDef {
  name: string;
  description: string;
  attributes: string[];
}

export interface NovelRelationTypeDef {
  name: string;
  description: string;
}

export interface NovelOntology {
  entity_types: NovelEntityTypeDef[];
  relation_types: NovelRelationTypeDef[];
}

/** 当前实体类型（来自受控词表，库里改完即刻生效）。 */
export function novelEntityTypes(): NovelEntityTypeDef[] {
  return currentVocabulary().entities.map((t) => ({
    name: t.name,
    description: t.description,
    attributes: [...t.attributes],
  }));
}

/** 当前关系类型（来自受控词表）。 */
export function novelRelationTypes(): NovelRelationTypeDef[] {
  return currentVocabulary().relations.map((t) => ({
    name: t.name,
    description: t.description,
  }));
}

/** 当前实体类型名集合 —— NER 的校验白名单。 */
export function novelEntityTypeNames(): ReadonlySet<string> {
  return new Set(currentVocabulary().entities.map((t) => t.name));
}

export function isNovelEntityType(name: string): boolean {
  return novelEntityTypeNames().has(name);
}

/** 默认本体：项目没有自定义本体时的兜底。 */
export function defaultOntology(): NovelOntology {
  return { entity_types: novelEntityTypes(), relation_types: novelRelationTypes() };
}

export interface ToNamedResult {
  name: string;
  description: string;
}

export function toNamed(e: unknown, fallback: string): ToNamedResult {
  if (typeof e === 'string') {
    return { name: e, description: '' };
  }
  const objE = e as { name?: string; description?: string } | null;
  return { name: objE?.name || fallback, description: objE?.description || '' };
}

/**
 * 把 project.ontology(可能为 {entity_types, edge_types},元素为 string 或 {name,description})
 * 映射为 NovelOntology;缺失或为空时用默认本体(受控词表)。
 */
export function toOntology(o: unknown): NovelOntology {
  const obj = o as { entity_types?: unknown[]; edge_types?: unknown[] } | null;
  if (obj && Array.isArray(obj.entity_types) && obj.entity_types.length > 0) {
    return {
      entity_types: obj.entity_types.map((e) => ({ ...toNamed(e, 'Entity'), attributes: [] as string[] })),
      relation_types: Array.isArray(obj.edge_types)
        ? obj.edge_types.map((r) => toNamed(r, 'RELATED_TO'))
        : [],
    };
  }
  return defaultOntology();
}
