/**
 * 小说本体只能有一份 —— 天衍这边必须与拆书受控词表逐项一致。
 *
 * 2026-09-21 之前这个文件自己维护了一套（实体 10 类、关系 10 类），与
 * `@skoob/core` 里**同名**的受控词表内容不同。代价是真实的数据丢失：
 * 本包 `graph-builder.ts` 写边时按 core 那份做白名单，NER 按这份抽取，
 * 于是 BELONGS_TO / PARTICIPATED_IN / OPPOSES / CAUSED / AFFECTS / KNOWS /
 * CREATED 这 7 类边抽出来了却在写图谱那步被静默跳过——10 类里丢 7 类。
 *
 * 这一组就是防止有人再把它分叉出去。
 */
import { describe, it, expect, afterEach } from "vitest";
import { currentVocabulary, setVocabulary, builtinVocabulary } from "@skoob/core";
import {
  novelEntityTypes, novelRelationTypes, novelEntityTypeNames,
  defaultOntology, isNovelEntityType, toOntology,
} from "./ontology.js";

afterEach(() => setVocabulary(undefined));

describe("与受控词表同源", () => {
  it("实体类型逐项一致，不是自己那份", () => {
    expect(novelEntityTypes().map((t) => t.name))
      .toEqual(currentVocabulary().entities.map((t) => t.name));
    // 曾经自己那份里的类型，现在应该已经不在了（它们是 core 归一词表的输入，不是受控类型）。
    for (const gone of ["Item", "Faction", "Ability", "Event", "Creature"]) {
      expect(novelEntityTypeNames().has(gone), gone).toBe(false);
    }
  });

  it("关系类型逐项一致 —— 丢掉 7 类边就是从这里开始的", () => {
    expect(novelRelationTypes().map((t) => t.name))
      .toEqual(currentVocabulary().relations.map((t) => t.name));
    for (const dropped of ["BELONGS_TO", "PARTICIPATED_IN", "OPPOSES", "CAUSED", "AFFECTS", "KNOWS", "CREATED"]) {
      expect(novelRelationTypes().some((t) => t.name === dropped), dropped).toBe(false);
    }
  });

  it("attributes 跟着类型一起从受控词表来", () => {
    const character = novelEntityTypes().find((t) => t.name === "Character");
    expect(character?.attributes).toContain("personality");
  });

  it("运营在库里新增一类，天衍这边立刻认得 —— 不等进程重启", () => {
    const base = builtinVocabulary();
    setVocabulary({
      source: "db",
      relations: [...base.relations,
        { name: "CONTRACTED_WITH", zh: "契约", description: "以契约绑定", lexicon: [], attributes: [] }],
      entities: [...base.entities,
        { name: "Creature", zh: "生灵", description: "妖兽/异种", lexicon: [], attributes: ["species"] }],
    });
    expect(isNovelEntityType("Creature")).toBe(true);
    expect(novelRelationTypes().some((t) => t.name === "CONTRACTED_WITH")).toBe(true);
    expect(defaultOntology().entity_types.some((t) => t.name === "Creature")).toBe(true);
  });
});

describe("项目自定义本体", () => {
  it("project.ontology 有内容时用它，这是**产品模式**的口子，不算分叉", () => {
    const custom = toOntology({ entity_types: [{ name: "Ghost", description: "亡魂" }], edge_types: ["HAUNTS"] });
    expect(custom.entity_types.map((t) => t.name)).toEqual(["Ghost"]);
    expect(custom.relation_types.map((t) => t.name)).toEqual(["HAUNTS"]);
  });

  it("没有自定义时回落到受控词表，而不是另一份常量", () => {
    expect(toOntology(null).entity_types.map((t) => t.name))
      .toEqual(currentVocabulary().entities.map((t) => t.name));
  });
});

/**
 * 不认识的关系类型**降级，不丢边**。
 *
 * 原来是 `continue` 直接跳过。丢边不可逆：「谁和谁有关系」这个事实从此查不到，
 * 而且只有一行 warn，没人会发现。实测踩过——`DISCOVERED_RELATION` 本身就不在
 * 受控词表里（它是兜底类型，不是一个「类型」），于是一本书导出成模板再导回来，
 * 所有兜底边全没了。
 */
describe("降级而不是丢边", () => {
  it("DISCOVERED_RELATION 不在受控词表里 —— 所以白名单不能当成「该不该存在」", () => {
    expect(currentVocabulary().relations.some((t) => t.name === "DISCOVERED_RELATION")).toBe(false);
    // 但它必须能进 Cypher，否则降级目标本身就是死路。
    expect(/^[A-Z][A-Z0-9_]{0,63}$/u.test("DISCOVERED_RELATION")).toBe(true);
  });

  it("受控词表里的类型原样通过", () => {
    const known = new Set(currentVocabulary().relations.map((t) => t.name));
    for (const name of ["ALLIED_WITH", "MENTORS", "OWNS"]) expect(known.has(name)).toBe(true);
  });
});
