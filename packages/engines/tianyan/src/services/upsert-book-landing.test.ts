/**
 * `upsertBook` 必须把拆书的全部产物落进图谱。
 *
 * 回归 2026-08-29 审计。那次 1440 章拆完之后，图谱里只有：
 * ```
 * MATCH (n) WHERE n.graph_id='gou-zai-chu-sheng-mo-men' RETURN labels(n)[0], count(*)
 * → Chapter 1440      （而且是 RAG 分块器建的空壳，只有 graph_id + number）
 * ```
 * 没有 Graph 节点、没有本体、没有实体、没有设定、没有卷、**没有一条边**。
 *
 * 本用例用记录型 neo4j 假件核对真实发出的 Cypher 与参数：
 * 本体建了没有、章纲带摘要没有、大纲落了没有、关系是不是**边**、
 * 实体是不是按 (graph_id, name) 隔离。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { GraphBuilderService } from "./graph-builder.js";
import type { BookTemplateData } from "@skoob/core";

interface Recorded { cypher: string; params: Record<string, unknown> }

let writes: Recorded[];
function recordingNeo4j() {
  writes = [];
  return {
    executeWrite: vi.fn(async (cypher: string, params: Record<string, unknown> = {}) => {
      writes.push({ cypher, params });
      return [];
    }),
    executeRead: vi.fn(async () => []),
  };
}

/** 找出包含全部关键字的那条写查询。 */
function findWrite(...needles: string[]): Recorded | undefined {
  return writes.find((w) => needles.every((n) => w.cypher.includes(n)));
}

const BOOK: BookTemplateData = {
  origin: "deconstructed",
  graphId: "gou-zai",
  title: "苟在初圣魔门当人材",
  author: "佚名",
  license: "owned",
  genre: "仙侠",
  synopsis: "带着百世书重生的魔门弟子",
  style: {
    perspective: "第三人称限知", narrativeDistance: "贴近主角",
    proseRhythm: "短句推进", dialoguePattern: "信息不对称", suspensePattern: "先果后因",
  },
  worldview: {
    era: "架空修真", setting: "魔门七宗并立", socialOrder: "贡献点体系",
    powerSystem: "果位体系", coreConflict: "苟活与证道", hardRules: ["百世书必有代价"],
  },
  volumes: [{ number: 1, title: "第一卷 入宗", summary: "拜入初圣宗", chapterStart: 1, chapterEnd: 2 }],
  cycles: [{
    id: "cycle-1", title: "入宗", goal: "拜入", pressure: "倾轧",
    reversal: "百世书显威", climax: "入宗", payoff: "资源", chapterStart: 1, chapterEnd: 2,
  }],
  agents: [{
    tier: "major", name: "吕阳", type: "protagonist", persona: "外门弟子",
    appearance: "青衫", bio: "带着百世书重生。", goal: "证道", conflict: "宗门倾轧",
    abilities: "百世书", relationships: "受制于补天峰主", growth: "从苟活到落子",
    plot_weight: 99, flow_tags: ["气运之子"],
  }, {
    tier: "minor", name: "补天峰主", type: "antagonist", persona: "峰主",
    appearance: "灰袍", bio: "初圣宗补天峰之主。", goal: "掌控", conflict: "与吕阳对立",
    abilities: "补天术", relationships: "压制吕阳", growth: "",
    plot_weight: 80, flow_tags: [],
  }],
  settings: [{ name: "初圣宗", domain: "location", content: "魔门七宗之一，以贡献点换取功法资源。" }],
  chapterCards: [
    { number: 1, title: "百世书", summary: "百世书翻开第一页", events: ["翻书"], hooks: ["钩子"], rhythm: "setup" },
    { number: 2, title: "顺天易", summary: "顺天易，逆天难", events: ["入宗"], hooks: ["钩子2"], rhythm: "reversal" },
  ],
  outlines: [
    { id: "engine", kind: "story-engine", title: "苟与争", summary: "每次苟活都在积累证道的筹码" },
  ],
  relations: [
    { from: "吕阳", to: "补天峰主", type: "HOSTILE_TO", chapters: [1, 2], evidence: "被压制" },
    { from: "补天峰主", to: "吕阳", type: "EXPLOITS", chapters: [2], evidence: "驱使办事" },
  ],
  index: { schemaVersion: 2, bookId: "gou-zai", title: "苟在初圣魔门当人材", sourceRevision: "a".repeat(64), builtAt: "2026-08-29T00:00:00.000Z", chapters: [] },
} as unknown as BookTemplateData;

let graph: GraphBuilderService;
beforeEach(async () => {
  graph = new GraphBuilderService(recordingNeo4j() as never);
  await graph.upsertBook(BOOK);
});

describe("本体 —— 拆书路径以前根本不建", () => {
  it("EntityType 入图谱，7 类齐全", () => {
    const write = findWrite("EntityType", "HAS_TYPE");
    expect(write).toBeDefined();
    const types = write!.params.entityTypes as Array<{ name: string }>;
    expect(types.map((t) => t.name)).toEqual(expect.arrayContaining([
      "Character", "Organization", "Location", "Artifact", "Rule", "Resource", "Concept",
    ]));
  });

  it("RelationType 入图谱：固定关系类别齐全，一次性动作不是类型", () => {
    const write = findWrite("RelationType", "HAS_RELTYPE");
    expect(write).toBeDefined();
    const types = (write!.params.relationTypes as Array<{ name: string }>).map((t) => t.name);
    expect(types).toEqual(expect.arrayContaining(["KIN_OF","LOVES","MENTORS","FELLOW_OF","MEMBER_OF","HOSTILE_TO","OWNS","RELATED_TO"]));
    expect(types).not.toContain("HELPS");
  });

  it("本体带 graph_id 作用域，不跨书污染", () => {
    expect(findWrite("EntityType")!.cypher).toContain("graph_id: $graphId");
  });
});

describe("章纲 —— 最贵的产物必须落库", () => {
  it("Chapter 节点带摘要/事件/钩子/节奏，不再是空壳", () => {
    const write = findWrite("MERGE (n:Chapter", "n.summary");
    expect(write).toBeDefined();
    expect(write!.cypher).toContain("n.events");
    expect(write!.cypher).toContain("n.hooks");
    expect(write!.cypher).toContain("n.rhythm");
    expect(write!.params.cards).toHaveLength(2);
  });

  it("主键统一为 (graph_id, number) —— 不再有 chapter_num 那一套", () => {
    const write = findWrite("MERGE (n:Chapter")!;
    expect(write.cypher).toContain("{graph_id: $graphId, number: c.number}");
    expect(write.cypher).not.toContain("chapter_num");
  });

  it("挂 HAS_CHAPTER 边 —— 不挂的话按图谱查这本书数出来是 0 章", () => {
    expect(findWrite("MERGE (n:Chapter")!.cypher).toContain("HAS_CHAPTER");
  });
});

describe("逆向大纲 —— 以前抽出来就丢", () => {
  it("Outline 节点落库并挂 HAS_OUTLINE", () => {
    const write = findWrite("Outline");
    expect(write).toBeDefined();
    expect(write!.cypher).toContain("HAS_OUTLINE");
    expect(write!.params.outlines).toHaveLength(1);
  });
});

describe("关系 —— 必须是边，不是设定条目", () => {
  it("按关系类型分组写边，类型出现在关系位置上", () => {
    expect(findWrite("[e:HOSTILE_TO]")).toBeDefined();
    expect(findWrite("[e:EXPLOITS]")).toBeDefined();
  });

  it("两端用 MATCH 而不是 MERGE —— 不造只有名字的孤儿节点", () => {
    const write = findWrite("[e:HOSTILE_TO]")!;
    expect(write.cypher).toContain("MATCH (a:Entity {graph_id: $graphId, name: r.from})");
    expect(write.cypher).toContain("MATCH (b:Entity {graph_id: $graphId, name: r.to})");
  });

  it("边带证据章号", () => {
    expect((findWrite("[e:HOSTILE_TO]")!.params.rows as Array<{ chapters: number[] }>)[0]!.chapters)
      .toEqual([1, 2]);
  });

  it("认不出的类型不拼进 Cypher：原词保留在观察与边上，边落「其他关联」", async () => {
    const g = new GraphBuilderService(recordingNeo4j() as never);
    await g.upsertBook({
      ...BOOK,
      relations: [{ from: "吕阳", to: "补天峰主", type: "DROP_DATABASE", chapters: [], evidence: "" }],
    } as unknown as BookTemplateData);
    expect(writes.some((w) => w.cypher.includes("DROP_DATABASE"))).toBe(false);
    expect(writes.some(w=>w.cypher.includes("WritingObservation") && JSON.stringify(w.params).includes("DROP_DATABASE"))).toBe(true);
    const edge = findWrite("[e:RELATED_TO]");
    expect(edge).toBeDefined();
    expect(JSON.stringify(edge!.params)).toContain("DROP_DATABASE");
  });
});

describe("实体按书隔离", () => {
  it("Entity 按 (graph_id, name) 合并 —— 全局按 name 会让两本书的同名角色互相覆盖", () => {
    const write = findWrite("MERGE (n:Entity")!;
    expect(write.cypher).toContain("MERGE (n:Entity {graph_id: $graphId, name: a.name})");
    expect(write.cypher).not.toContain("MERGE (n:Entity {name: a.name})");
  });
});

describe("原有产物没有被挤掉", () => {
  it("Graph 节点、卷、设定照旧写", () => {
    expect(findWrite("MERGE (g:Graph")).toBeDefined();
    expect(findWrite("Volume")).toBeDefined();
    expect(findWrite("MERGE (s:Setting")).toBeDefined();
  });
});

it("import classifies raw words with the shared relation lexicon and preserves staged evidence",async()=>{
  const g=new GraphBuilderService(recordingNeo4j() as never,{} as never,{} as never);
  await g.upsertBook({...BOOK,relations:[{from:"吕阳",to:"补天峰主",type:"缔盟",chapters:[2],evidence:"第二章订盟",assertion:"affirmed",validFromChapter:2,validToChapter:4}]} as unknown as BookTemplateData);
  const write=findWrite("[e:ALLIED_WITH]");
  expect(write).toBeDefined();expect(write!.cypher).toContain("e.fact_records");
  const rows=write!.params.rows as any[];
  expect(rows[0].rawKinds).toEqual(["缔盟"]);
  expect(JSON.parse(rows[0].factRecords[0])).toMatchObject({validFromChapter:2,validToChapter:4});
});
