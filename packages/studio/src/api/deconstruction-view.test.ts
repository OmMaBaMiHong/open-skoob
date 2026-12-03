/**
 * 拆书视图测试 —— 「真实产出内容」那部分的映射。
 *
 * 计数好测，内容不好测：它是一串 Cypher 到前端展示结构的映射，中间任何一处
 * 字段名写错，页面上就是一片空白，而后端一声不吭。这里把每位师傅的映射钉住。
 *
 * 直接测 collectSamples，不经过 readDeconstructionDetail：后者要读 Postgres，
 * 没有记录时会返回 null，测试就会**空转通过**——那比没有测试更糟。
 */
import { describe, it, expect } from "vitest";
import { collectSamples, readAssetPage, listAssetCategories } from "./deconstruction-view.js";
import type { AuditGraphPort } from "./deconstruction-audit.js";
import { deconstructionExportFiles } from "./deconstruction-export.js";

it("展示新题材与新钩子，不用标准分类覆盖原始标签", async () => {
  const graph = graphWith({ "coalesce(g.genre": [{ genre: "other", genreLabel: "赛博修仙悬疑",
    subGenre: "算力流", firstHook: JSON.stringify({ type: "设定钩子", chapter: 2, text: "祖辈算力" }) }] });
  const result = await readAssetPage(graph, "book", "opening");
  expect(result.items.find(x => x.id === "genre")?.kind).toBe("赛博修仙悬疑");
  expect(result.items.find(x => x.id === "opening-craft")?.fields)
    .toContainEqual({ label: "第一个钩子", value: "设定钩子（第 2 章）：祖辈算力" });
});

/**
 * 按 Cypher 特征作答的假图谱。
 *
 * 匹配的是查询里的关键片段，和真实实现耦合——这是有意的：
 * 改了 Cypher 却忘了改映射，这里就会红。
 */
function graphWith(rows: Readonly<Record<string, unknown[]>>): AuditGraphPort {
  return {
    executeRead: async <T,>(cypher: string): Promise<T[]> => {
      for (const [key, value] of Object.entries(rows)) {
        if (cypher.includes(key)) return value as T[];
      }
      return [] as unknown as T[];
    },
  };
}

it("keeps cycle pagination sorting inside the aggregate projection", async () => {
  const graph: AuditGraphPort = { executeRead: async <T,>(cypher: string): Promise<T[]> => {
    if (cypher.includes("count(c) AS n")) return [{ n: 1 }] as T[];
    // Neo4j drops unprojected node variables after count(ch).
    expect(cypher).toContain("coalesce(c.cycle_id,elementId(c)) AS sortId");
    expect(cypher.split("ORDER BY")[1]).not.toMatch(/\bc\./u);
    return [{ id: "cycle-a", title: "镇凶旧案", start: 1, end: 3, covers: 3 }] as T[];
  } };
  const page = await readAssetPage(graph, "mother-book", "cycles");
  expect(page.total).toBe(1);
  expect(page.items[0]).toMatchObject({ id: "cycle-a", name: "镇凶旧案", kind: "1-3章 · 3 章已完成" });
});

it("reports the complete foreshadow total on every page", async () => {
  const all = Array.from({ length: 60 }, (_, i) => ({ id: `f-${i}`, title: `伏笔${i}`, setup: "铺垫", payoff: "回收", status: "pending", start: i + 1, end: 0 }));
  const graph: AuditGraphPort = { executeRead: async <T,>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> => {
    if (cypher.includes("count(f) AS n")) return [{ n: all.length }] as T[];
    return all.slice(Number(params.offset), Number(params.offset) + Number(params.limit)) as T[];
  } };
  const first = await readAssetPage(graph, "book", "foreshadows", 0, 50);
  const last = await readAssetPage(graph, "book", "foreshadows", 50, 50);
  expect(first.total).toBe(60);
  expect(last.total).toBe(60);
  expect([...first.items, ...last.items].map(item => item.id)).toEqual(all.map(item => item.id));
});

it("paginates hooks by flattened hook rows rather than skipping whole chapters", async () => {
  const chapters = [
    { number: 1, title: "一", list: ["h1", "h2", "h3"], chapterSummary: "s1" },
    { number: 2, title: "二", list: ["h4", "h5"], chapterSummary: "s2" },
    { number: 3, title: "三", list: ["h6"], chapterSummary: "s3" },
  ];
  const graph: AuditGraphPort = { executeRead: async <T,>(cypher: string, params: Record<string, unknown> = {}) => {
    if (cypher.includes("sum(size(c.hooks))")) return [{ n: 6 }] as T[];
    if (cypher.includes("UNWIND")) {
      const flattened = chapters.flatMap(chapter => chapter.list.map((text, itemIndex) => ({ ...chapter, text, itemIndex })));
      const offset = Number(params.offset ?? 0), limit = Number(params.limit ?? 50);
      return flattened.slice(offset, offset + limit) as T[];
    }
    const offset = Number(params.offset ?? 0), limit = Number(params.limit ?? 50);
    return chapters.slice(offset, offset + limit) as T[];
  } };
  const page = await readAssetPage(graph, "book", "hooks", 2, 2);
  expect(page.total).toBe(6);
  expect(page.items.map(item => item.name)).toEqual(["h3", "h4"]);
});

it("uses stable outline ids from the outline node, with graph identity for legacy nodes", async () => {
  const calls: string[] = [];
  const graph: AuditGraphPort = { executeRead: async <T,>(cypher: string) => {
    calls.push(cypher);
    if (cypher.includes("count(o) AS n")) return [{ n: 2 }] as T[];
    return [
      { id: "outline-id-stored", kind: "story-engine", title: "主线", summary: "全量大纲",
        payloadJson: JSON.stringify({ conflictMechanism: "冲突不断升级", subplots: [{ name: "暗线", payoff: "完整回收" }],
          openAnalysis: "完整分析".repeat(6_000), rawText: "不得进入提示的原文" }) },
      { id: "4:legacy-node-id", kind: "ending-state", title: "结局", summary: "结局状态" },
    ] as T[];
  } };
  const page = await readAssetPage(graph, "book", "outlines");
  expect(calls.some(cypher => cypher.includes("coalesce(o.outline_id, elementId(o))"))).toBe(true);
  expect(calls.some(cypher => cypher.includes("o.payload_json"))).toBe(true);
  expect(calls.some(cypher => cypher.includes("coalesce(o.outline_id,o.id,elementId(o))"))).toBe(true);
  expect(page.items.map(item => item.id)).toEqual(["outline-id-stored", "4:legacy-node-id"]);
  expect(page.items[0]?.fields).toEqual([
    { label: "conflictMechanism", value: "冲突不断升级" },
    { label: "subplots", value: JSON.stringify([{ name: "暗线", payoff: "完整回收" }]) },
    { label: "openAnalysis", value: "完整分析".repeat(6_000) },
  ]);
  expect(JSON.stringify(page.items)).not.toContain("不得进入提示的原文");
});

describe("设定师的产出", () => {
  const graph = graphWith({
    "RETURN e.name AS name": [
      { name: "朱慈", type: "Character", summary: "主角，崇祯帝嫡长孙", profiled: true },
      { name: "贾府", type: "Organization", summary: "抄家后的贾家", profiled: false },
      { name: "京师", type: "Location", summary: "都城", profiled: true },
    ],
    "type(r) AS rel": [
      { a: "朱慈", rel: "LOVES", b: "林黛玉" },
      { a: "朱慈", rel: "SUBORDINATE_TO", b: "贾府" },
    ],
    "count(e) AS t": [{ t: 18 }],
  });

  it("实体摊成可读条目，类型翻中文", async () => {
    const groups = await collectSamples(graph, "g1", "loremaster");
    const agents = groups.find((g) => g.group === "智能体")!;
    expect(agents.items.map((i) => i.name)).toEqual(["朱慈", "贾府", "京师"]);
    expect(agents.items.map((i) => i.kind)).toEqual(["角色", "势力", "地图"]);
  });

  it("总数用真实计数，不是样本条数", async () => {
    const groups = await collectSamples(graph, "g1", "loremaster");
    const agents = groups.find((g) => g.group === "智能体")!;
    // 样本 3 条，库里 18 个——前端要显示 18，并给出「还有 15 条」
    expect(agents.total).toBe(18);
    expect(agents.items).toHaveLength(3);
  });

  it("档案没生成的标出来——空档案的智能体召唤出来只有半成品行为", async () => {
    const groups = await collectSamples(graph, "g1", "loremaster");
    const agents = groups.find((g) => g.group === "智能体")!;
    expect(agents.items[1]!.detail).toContain("档案未生成");
    expect(agents.items[0]!.detail).not.toContain("档案未生成");
  });

  it("关系是「谁 → 谁」加中文关系名，不是原始枚举", async () => {
    const groups = await collectSamples(graph, "g1", "loremaster");
    const rel = groups.find((g) => g.group === "关系网")!;
    expect(rel.items.map((i) => i.name)).toEqual(["朱慈 → 林黛玉", "朱慈 → 贾府"]);
    expect(rel.items.map((i) => i.kind)).toEqual(["婚恋", "从属"]);
  });
});

describe("脉络师的产出", () => {
  const graph = graphWith({
    "o.kind AS kind": [
      { kind: "story-engine", title: "从弃子到王者", summary: "核心驱动力是身份之谜" },
      { kind: "ending-state", title: "裂土封王", summary: "结局态" },
    ],
    "c.title AS title": [
      { title: "上半场", summary: "入京", covers: 6 },
      { title: "下半场", summary: "掌府", covers: 6 },
    ],
  });

  it("逆向大纲的 kind 翻成中文", async () => {
    const groups = await collectSamples(graph, "g1", "weaver");
    const outline = groups.find((g) => g.group === "逆向大纲")!;
    expect(outline.items.map((i) => i.kind)).toEqual(["故事引擎", "结局态"]);
    expect(outline.items[0]!.name).toBe("从弃子到王者");
    expect(outline.items[0]!.detail).toContain("身份之谜");
  });

  it("叙事单元带覆盖章数", async () => {
    const groups = await collectSamples(graph, "g1", "weaver");
    const cycles = groups.find((g) => g.group === "叙事单元")!;
    expect(cycles.items.map((i) => i.kind)).toEqual(["6 章", "6 章"]);
  });
});

describe("纪事师的产出", () => {
  it("章纲带章号与标题，正文进 detail", async () => {
    const graph = graphWith({
      "c.number AS number": [
        { number: 12, title: "抄家", summary: "贾府被查抄，朱慈入局。" },
        { number: 13, title: "", summary: "湘云被发卖。" },
      ],
      "count(c) AS t": [{ t: 174 }],
    });
    const groups = await collectSamples(graph, "g1", "chronicler");
    const cards = groups.find((g) => g.group === "章纲")!;
    expect(cards.total).toBe(174);
    expect(cards.items[0]!.name).toBe("第 12 章 · 抄家");
    expect(cards.items[0]!.detail).toBe("贾府被查抄，朱慈入局。");
    // 无标题的章不要拖一个空的分隔符
    expect(cards.items[1]!.name).toBe("第 13 章");
  });
});

describe("本体师的产出", () => {
  it("受控词表直接列出来——用户要看得见模型只能从这些里选", async () => {
    const graph = graphWith({
      "t.name AS name, coalesce(t.zh": [
        { name: "Character", zh: "角色" }, { name: "Organization", zh: "势力" },
      ],
      "t.name AS name, coalesce(t.description": [
        { name: "LOVES", description: "情感牵系" },
      ],
      "v.name AS name": [{ name: "上卷" }, { name: "下卷" }],
    });
    const groups = await collectSamples(graph, "g1", "ontologist");
    expect(groups.find((g) => g.group === "实体类型（受控词表）")!.items.map((i) => i.name))
      .toEqual(["角色", "势力"]);
    expect(groups.find((g) => g.group === "关系类型（受控词表）")!.items[0]!.detail)
      .toBe("情感牵系");
    expect(groups.find((g) => g.group === "卷骨架")!.items.map((i) => i.name))
      .toEqual(["上卷", "下卷"]);
  });

  it("没识别到卷结构时不给空的卷骨架分组", async () => {
    const graph = graphWith({
      "t.name AS name, coalesce(t.zh": [{ name: "Character", zh: "角色" }],
      "t.name AS name, coalesce(t.description": [],
      "v.name AS name": [],
    });
    const groups = await collectSamples(graph, "g1", "ontologist");
    expect(groups.some((g) => g.group === "卷骨架")).toBe(false);
  });
});

describe("Neo4j 整数", () => {
  it("章号与计数用 Neo4j Integer 回来时也要正确", async () => {
    // 驱动返回的是 { toNumber() } 而不是原生 number，直接模板字符串会印出 [object Object]
    const graph = graphWith({
      "c.number AS number": [
        { number: { toNumber: () => 7 }, title: "七", summary: "第七章" },
      ],
      "count(c) AS t": [{ t: { toNumber: () => 174 } }],
    });
    const groups = await collectSamples(graph, "g1", "chronicler");
    const cards = groups.find((g) => g.group === "章纲")!;
    expect(cards.items[0]!.name).toBe("第 7 章 · 七");
    expect(cards.total).toBe(174);
  });
});

it("paginates the full chapter catalog even when only the trial has analysis", async () => {
  const catalog = Array.from({ length: 120 }, (_, i) => ({ number: i + 1, title: `第${i + 1}章 原标题` }));
  const graph: AuditGraphPort = { executeRead: async <T,>(cypher: string, params?: Record<string, unknown>) => {
    if (cypher.includes("collect(DISTINCT e.name)")) {
      expect(params?.offset).toBe(0);
      expect(params?.numbers).toEqual(catalog.slice(50, 100).map(chapter => chapter.number));
      return [];
    }
    return [{ n: 10 }] as T[];
  } };
  const result = await readAssetPage(graph, "source", "chapters", 50, 50, catalog);
  expect(result.total).toBe(120);
  expect(result.items).toHaveLength(50);
  expect(result.items[0]).toMatchObject({ id: "ch-51", name: "第51章 原标题", kind: "待拆" });
  expect(result.items.at(-1)?.id).toBe("ch-100");
});

it("uses original chapter titles in the downloaded analysis and skips pending chapters", async () => {
  const catalog = [
    { number: 1, title: "第一回 风起" },
    { number: 2, title: "渡口" },
    { number: 3, title: "尚未拆解" },
  ];
  const graph = graphWith({
    "collect(DISTINCT e.name)": [
      { number: 1, title: "风起", summary: "第一章的分析" },
      { number: 2, title: "第二章 模型生成的名称", summary: "第二章的分析" },
    ],
    "count(c) AS n": [{ n: 2 }],
  });
  const visible = await readAssetPage(graph, "source", "chapters", 0, 50, catalog);
  const analyzed = await readAssetPage(graph, "source", "chapters", 0, 50, catalog, "analyzed");
  expect(analyzed.total).toBe(2);
  expect(analyzed.items.map(item => item.name)).toEqual(["第一回 风起", "第 2 章 · 渡口"]);
  expect(analyzed.items.map(item => item.name)).toEqual(visible.items.slice(0, 2).map(item => item.name));
  const files = deconstructionExportFiles("原著", [{
    kind: "chapters", label: "章节目录", items: analyzed.items, sourceChapterCount: catalog.length,
  }])!;
  const chapters = new TextDecoder().decode(files["章节目录.md"]);
  expect(chapters).toContain("## 第一回 风起");
  expect(chapters).toContain("## 第 2 章 · 渡口");
  expect(chapters).not.toContain("尚未拆解");
  expect(new TextDecoder().decode(files["成果清单.md"])).toContain("已拆 2 章，原文章节总数：3");
});

/*
 * 开篇写法 —— 这一组盯的是「替作者编负面结论」那个回归。
 *
 * 原来是一张固定的网文指标表：hookPosition 缺省 -1、conflictWithin300 缺省 false、
 * verdict.passed 缺省 false、score 缺省 0。模型没评估和书里确实没有，
 * 落到页面上是同一句「❌ 没有」「0 分 · 开篇有硬伤」。
 * 不是每本书都有金手指、前 300 字冲突、500 字内主角出场——纯文学、短篇、
 * 慢热正剧本来就不按这套写，那不是缺陷。没有的东西不该占位，更不该被判负。
 */
describe("开篇写法：没有的不显示，绝不显示成「没有」", () => {
  const dims = (r: { items: ReadonlyArray<{ table?: { rows: ReadonlyArray<ReadonlyArray<string>> } }> }) => r.items.flatMap(i => i.table?.rows.map(row => row[0]) ?? []);
  const withReport = (report: unknown) =>
    graphWith({ "HAS_GOLDEN_THREE": [{ report: JSON.stringify(report), goldFingerActual: "" }] });

  it("模型只报了两条，就只显示两条——不补齐成一张表", async () => {
    const result = await readAssetPage(withReport({
      observations: [
        { dimension: "首个钩子", finding: "债主踹门", chapter: 1, position: 860, evidence: "门被一脚踹开" },
        { dimension: "信息密度", finding: "几乎不铺设定", chapter: 1 },
      ],
    }), "book", "golden-three");
    // 按章归组：第 1 章一张表，只有模型报的两条
    expect(result.items.map(i => i.name)).toEqual(["第 1 章"]);
    expect(dims(result)).toEqual(["首个钩子（第 860 字）", "信息密度"]);
  });

  it("模型新增的维度原样保留，不被映射掉", async () => {
    const result = await readAssetPage(withReport({
      observations: [{ dimension: "叙述者可靠性", finding: "第一人称，刻意隐瞒了关键事实" }],
    }), "book", "golden-three");
    expect(dims(result)).toEqual(["叙述者可靠性"]);
  });

  it("一条观察都没有 → 这本书没有这份资产，不是一份空报告", async () => {
    const result = await readAssetPage(withReport({ observations: [] }), "book", "golden-three");
    expect(result.items).toEqual([]);
  });

  it("不给分数、不判合格——页面上不该出现任何评级", async () => {
    const result = await readAssetPage(withReport({
      observations: [{ dimension: "首个钩子", finding: "债主踹门", chapter: 1 }],
      openingApproach: "冷开场直接进冲突",
    }), "book", "golden-three");
    const rendered = JSON.stringify(result);
    for (const word of ["分", "硬伤", "合格", "留得住读者", "硬指标"]) {
      expect(rendered).not.toContain(word);
    }
  });

  it("旧格式报告照样能读，但哨兵值不转成「没有」", async () => {
    const result = await readAssetPage(withReport({
      chapter1: {
        // 这些全是 zod 默认值，代表「模型没评估」
        hookPosition: -1, hookText: "", conflictWithin300: false,
        protagonistAppearAt: 0, goldFingerShown: "false", infoLoad: "",
        // 这一条是真的有内容
        personaContrast: "落魄皇子却懂账房",
      },
      chapter2: {}, chapter3: {},
      verdict: { passed: false, score: 0, strengths: [], risks: [], platformFit: "" },
    }), "book", "golden-three");
    expect(dims(result)).toEqual(["人设反差"]);
    const rendered = JSON.stringify(result);
    expect(rendered).not.toContain("❌");
    expect(rendered).not.toContain("0 分");
    expect(rendered).not.toContain("false");
  });
});


it("存量 cards 档案按字段展示，读取持久化权重并保留嵌套角色", async () => {
  const graph = graphWith({ "RETURN e.name AS name": [{ name: "总部", plotWeight: {toNumber: () => 71},
    extra: JSON.stringify({ name: "总部", plot_weight: 50, cards: [{name: "总部", type: "faction_leader", persona: "管理灵异事件", bio: "总部简介", plot_weight: 143,
      roles: [{name: "曹延华", persona: "副部长"}], rules: {access: ["封锁", "保密"]},
      displayLabels: [{dimension: "asset-field", code: "rules", zh: "组织规则"}, {dimension: "asset-field", code: "access", zh: "准入"}]}], entityId: "internal-id" })
  }] });
  const item = (await readAssetPage(graph, "g1", "entity:Organization")).items[0]!;
  expect(item.fields).toContainEqual({label: "人设", value: "管理灵异事件"});
  expect(item.fields!.findIndex(f=>f.label=== "人设")).toBeLessThan(item.fields!.findIndex(f=>f.label.includes("内部角色")));
  expect(item.fields).toContainEqual({label: "剧情权重", value: "71"});
  expect(item.fields).toContainEqual({label: "内部角色 · 曹延华 · 人设", value: "副部长"});
  expect(item.fields).toContainEqual({label: "组织规则 · 准入", value: "封锁、保密"});
  expect(JSON.stringify(item.fields)).not.toMatch(/cards|entityId|internal-id|displayLabels|143/);
});


it("reuses audited relation and genre counts while retaining candidate cycles and the full chapter catalog", async () => {
  const queries: string[] = [];
  const graph: AuditGraphPort = { executeRead: async <T,>(cypher: string): Promise<T[]> => {
    queries.push(cypher);
    return (cypher.includes("c:CyclePlan") ? [{ n: 2 }] : []) as T[];
  } };
  const categories = await listAssetCategories(graph, "book", 318, { entityRelationEdges: 7, genreDecided: true });
  expect(categories.find(c => c.kind === "chapters")?.count).toBe(318);
  expect(categories.find(c => c.kind === "cycles")?.count).toBe(2);
  expect(categories.find(c => c.kind === "relations")?.count).toBe(7);
  expect(categories.find(c => c.kind === "opening")?.count).toBe(1);
  expect(queries.some(q => q.includes("RETURN count(r)"))).toBe(false);
  expect(queries.some(q => q.includes("g.genre IS NOT NULL"))).toBe(false);
});
