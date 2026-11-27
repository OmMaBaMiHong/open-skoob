/**
 * 拆书受控词表落库层测试。
 *
 * 盯四件事：库里那份赢过内置种子、脏名字进不了 Cypher 拼接位、
 * 库不可用时回落内置种子、种子刷新自己的行但不碰运营改过的。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import {
  builtinVocabulary, currentVocabulary, setVocabulary, refreshVocabulary, seedVocabulary,
  RELATION_TYPE_NAME_RE, ENTITY_TYPE_NAME_RE,
} from "../tianwang/vocabulary.js";
import { normalizeRelationType, isKnownRelationType, relationTypePromptDoc } from "../tianwang/masters.js";
import { NOVEL_RELATION_TYPES } from "../tianwang/masters-seed.js";
import { __setPoolForTest } from "../db/pool.js";

afterEach(() => {
  setVocabulary(undefined);
  __setPoolForTest(null);
  vi.restoreAllMocks();
});

describe("内置种子", () => {
  it("种子把类型定义与归一词条合成了一份", () => {
    const v = builtinVocabulary();
    expect(v.source).toBe("builtin");
    expect(v.relations.map((r) => r.name)).toEqual(NOVEL_RELATION_TYPES.map((r) => r.name));
    // 词条与类型定义同住 masters-seed（2026-09-23 MD 那层已删）：一个类型 = 受控名 + 会命中它的写法。
    expect(v.relations.find((r) => r.name === "SUBORDINATE_TO")?.lexicon).toContain("主仆");
    expect(v.entities.find((e) => e.name === "Organization")?.lexicon.length).toBeGreaterThan(0);
  });

  it("没刷过库时，归一走内置种子", () => {
    expect(currentVocabulary().source).toBe("builtin");
    expect(normalizeRelationType("主仆")).toBe("SUBORDINATE_TO");
  });
});

describe("关系类别是封闭的固定表", () => {
  it("库快照里多出来的关系类型不生效，也不进提示词——模型不能再往全站词表里加类型", async () => {
    __setPoolForTest({
      query: async () => ({
        rows: [
          { kind: "relation", name: "CONTRACTED_WITH", zh: "契约", description: "以契约绑定", lexicon: ["立契"], attributes: [] },
          { kind: "entity", name: "Character", zh: "角色", description: "", lexicon: ["人物"], attributes: [] },
        ],
      }),
    } as never);
    const v = await refreshVocabulary();
    expect(v.relations.map((r) => r.name)).toEqual(NOVEL_RELATION_TYPES.map((r) => r.name));
    expect(isKnownRelationType("CONTRACTED_WITH")).toBe(false);
    expect(relationTypePromptDoc()).not.toContain("CONTRACTED_WITH");
    expect(relationTypePromptDoc()).toContain("`MENTORS`（师徒）");
  });
});

describe("Cypher 注入边界", () => {
  it("关系类型名只收大写字母数字下划线", () => {
    for (const t of NOVEL_RELATION_TYPES) expect(RELATION_TYPE_NAME_RE.test(t.name)).toBe(true);
    // 这些一旦被拼进 `MERGE (a)-[r:${type}]->(b)` 就是注入。
    for (const bad of ["a]->(b) DETACH DELETE b //", "REL`", "小写", "WITH SPACE", "", "1START"]) {
      expect(RELATION_TYPE_NAME_RE.test(bad), bad).toBe(false);
    }
    expect(ENTITY_TYPE_NAME_RE.test("Character")).toBe(true);
    expect(ENTITY_TYPE_NAME_RE.test("Bad Name")).toBe(false);
  });

  it("库里混进脏名字也流不到拼接位：关系类别只来自代码里的固定表", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    __setPoolForTest({
      query: async () => ({
        rows: [
          { kind: "relation", name: "EVIL`]->() DETACH DELETE n //", zh: "", description: "", lexicon: [], attributes: [] },
          { kind: "entity", name: "Character", zh: "角色", description: "", lexicon: ["人物"], attributes: [] },
        ],
      }),
    } as never);
    const v = await refreshVocabulary();
    expect(v.relations.every((r) => RELATION_TYPE_NAME_RE.test(r.name))).toBe(true);
    expect(v.relations.map((r) => r.name)).not.toContain("EVIL`]->() DETACH DELETE n //");
  });
});

describe("回落", () => {
  it("库不可用时回落内置，且 MD 那条路还活着", async () => {
    __setPoolForTest(null);
    const v = await refreshVocabulary();
    expect(v.source).toBe("builtin");
    // 回落不是钉死一份快照：清空之后 currentVocabulary 仍然每次问 MD。
    expect(currentVocabulary().source).toBe("builtin");
    expect(normalizeRelationType("师徒")).toBe("MENTORS");
  });

  it("表是空的也回落内置——迁移建好表但种子没跑的那个窗口不能把拆书废掉", async () => {
    __setPoolForTest({ query: async () => ({ rows: [] }) } as never);
    expect((await refreshVocabulary()).source).toBe("builtin");
    expect(normalizeRelationType("主仆")).toBe("SUBORDINATE_TO");
  });
});

describe("实体表各自回落", () => {
  it("库里只有关系行时，实体回落内置、关系仍是固定表", async () => {
    __setPoolForTest({
      query: async () => ({
        rows: [{ kind: "relation", name: "CONTRACTED_WITH", zh: "契约", description: "", lexicon: ["立契"], attributes: [] }],
      }),
    } as never);
    const v = await refreshVocabulary();
    expect(v.relations.map((r) => r.name)).toEqual(NOVEL_RELATION_TYPES.map((r) => r.name));
    expect(v.entities.length).toBe(builtinVocabulary().entities.length);
  });
});

describe("种子与运营编辑各自的权威范围", () => {
  /*
   * 原来是 ON CONFLICT DO NOTHING：类型已存在就整行跳过，于是往种子里补的词条
   * 永远进不了已有类型——给 ALLIED_WITH 补「合作」，库里那行还是旧的。
   * 现在种子会刷新自己的行，但 WHERE 限定 source='builtin'，运营在管理端调过的
   * （source='discovered'）绝不被盖回去。
   */
  it("种子刷新 builtin 行、跳过 discovered 行", async () => {
    const sql: string[] = [];
    __setPoolForTest({
      query: async (text: string) => { sql.push(text); return { rows: [{ name: "x" }] }; },
    } as never);
    await seedVocabulary();
    const upsert = sql.find(t => t.includes("INSERT INTO"))!;
    expect(upsert).toContain("DO UPDATE SET");
    expect(upsert).toContain("lexicon = EXCLUDED.lexicon");
    expect(upsert).toMatch(/WHERE\s+\S*deconstruction_vocabulary\S*\.source = 'builtin'/);
  });
});
