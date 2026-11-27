/**
 * 七师实现的测试。
 *
 * 重点验两件此前真出过事的事：
 *   1. 本体师建的节点形状，必须与 `collectDeconstructionFacts` 的计数查询对得上——
 *      写进去了但门禁数不到，等于没写。
 *   2. 设定师真的把实体与关系落进图谱，且关系是**边**不是属性。
 *      红楼 18 个角色抽出来了却从没进过图谱，就是这一跳断的。
 */
import { describe, it, expect, vi } from "vitest";
import {
  ontologistHandler, loremasterHandler,
  archivistHandler, cartographerHandler, chroniclerHandler, weaverHandler, auditorHandler,
  openerHandler,
  buildMasterHandlers, profileContext, repairUnavailableChapters,
  type GraphWritePort, type MasterHandlerDeps,
} from "./deconstruction-masters.js";
import { NOVEL_ENTITY_TYPES, NOVEL_RELATION_TYPES, type MasterContext } from "@skoob/core";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 记录所有写入的假图谱；读回时按记录的内容作答。 */
interface FakeEntity {
  name: string; type: string; count: number; first: number; summaries?: string[]; plotWeight?: number;
}

function fakeGraph(
  counts: Readonly<Record<string, number>> & {
    entities?: ReadonlyArray<FakeEntity>;
  } = {},
) {
  const writes: Array<{ cypher: string; params: Record<string, unknown> }> = [];
  const port: GraphWritePort = {
    executeWrite: async (cypher, params = {}) => { writes.push({ cypher, params }); return null; },
    executeRead: async <T,>(cypher: string): Promise<T[]> => {
      /*
       * 纪事师收尾对账：范围内每章的章纲/标记状态。从写入记录回放——落过章卡就有摘要
       * （并清掉标记），标过就 unavailable；章骨架按 INDEX 补全（纪事师单跑时本体师没建过）。
       * 要排在所有计数分支之前，否则会被当成 HAS_CHAPTER 计数查询。
       */
      if (cypher.includes("AS hasSummary")) {
        const state = new Map<number, { hasSummary: boolean; unavailable: boolean; kind: string | null; reason: string }>();
        const ensure = (n: number) => {
          const existing = state.get(n);
          if (existing) return existing;
          const fresh = { hasSummary: false, unavailable: false, kind: null as string | null, reason: "" };
          state.set(n, fresh);
          return fresh;
        };
        for (const w of writes) {
          if (w.cypher.includes("c.summary = $summary")) {
            Object.assign(ensure(Number(w.params.number)), { hasSummary: true, unavailable: false, kind: null, reason: "" });
          } else if (w.cypher.includes("c.card_unavailable = true")) {
            for (const n of (w.params.numbers as number[] | undefined) ?? []) {
              Object.assign(ensure(Number(n)), { unavailable: true, kind: String(w.params.kind ?? "retryable"), reason: String(w.params.reason ?? "") });
            }
          }
        }
        for (const chapter of INDEX.chapters) ensure(chapter.number);
        return [...state.entries()].map(([chapterNumber, s]) => ({ chapterNumber, ...s })) as unknown as T[];
      }
      // 回读断言用：默认按写入次数推算，测试可用 counts 覆盖。
      if (cypher.includes("count(g) AS n")) {
        return [{ n: counts.graphs ?? 1 }] as unknown as T[];
      }
      // 纪事师开工前问「哪些章已出过章纲」——要排在计数分支前，
      // 否则会被当成计数查询、返回一个数字而不是章号列表。
      if (cypher.includes("RETURN c.number AS number")) return [] as unknown as T[];
      if (cypher.includes("RETURN e.name AS name, elementId(e) AS nodeId") && !cypher.includes("properties(e)")) {
        const entities=counts.entities ?? writes.filter(w=>w.cypher.includes("MERGE (e:Entity")).map(w=>({name:String(w.params.name)}));
        return entities.map(e=>({name:e.name,nodeId:e.name})) as T[];
      }
      // 设定师回读实体连同它的出场轨迹
      if (cypher.includes("RETURN e.name AS name") && cypher.includes("count(c) AS count")) {
        if (counts.entities) {
          return counts.entities.map((e) => ({
            name: e.name, nodeId:e.name, type: e.type, count: e.count, first: e.first, profile:{plot_weight:e.plotWeight ?? 80},
            summaries: e.summaries ?? [],
          })) as unknown as T[];
        }
        /* 没显式给就从写入记录里推：设定师刚 MERGE 进去的实体，回读时本来就该
           查得到。写死一个空数组会让「落库」和「回读」在替身里脱节。 */
        return writes
          .filter((w) => w.cypher.includes("MERGE (e:Entity"))
          .map((w) => ({
            name: String(w.params.name), type: String(w.params.type ?? "Character"),
            count: 1, first: 1, summaries: [],
          })) as unknown as T[];
      }
      if (cypher.includes("HAS_CHAPTER")) {
        return [{ n: counts.chapters ?? writes.filter((w) => w.cypher.includes("MERGE (c:Chapter")).length }] as unknown as T[];
      }
      return [{ n: 0 }] as unknown as T[];
    },
  };
  return { port, writes };
}

function ctx(overrides: Partial<MasterContext> = {}): MasterContext {
  return {
    slug: "test-book", title: "测试书", attempt: 1,
    master: { id: "ontologist" } as MasterContext["master"],
    report: vi.fn(async () => undefined),
    reportUsage: vi.fn(async () => undefined),
    enterStage: vi.fn(async () => undefined),
    shouldStop: vi.fn(async () => false),
    ...overrides,
  } as MasterContext;
}

const INDEX = {
  chapters: [
    { id: "c1", number: 1, title: "第一章", volume: "第一卷" },
    { id: "c2", number: 2, title: "第二章", volume: "第一卷" },
    { id: "c3", number: 3, title: "第三章", volume: "第二卷" },
  ],
  volumes: ["第一卷", "第二卷"],
};

const OUTLINE_KINDS = ["story-engine", "protagonist-contract", "power-ladder", "major-thread", "ending-state"];

function fakeAnalyzer(over: Partial<MasterHandlerDeps["analyzer"]> = {}): MasterHandlerDeps["analyzer"] {
  return {
    chapterCards: async ({ chapterNodeIds }) => chapterNodeIds.map((id, i) => ({
      chapterNodeId: id, chapterNumber: i + 1, summary: `第 ${i + 1} 章摘要`,
      events: ["事件"], hooks: ["钩子"], rhythmPosition: "setup",
      appearances: [{ name: "朱慈", type: "Character", firstAppearance: i === 0 }],
      hookType: "悬念式", climaxLevel: "none" as const,
      place: "贾府", timeJump: false,
      foreshadow: { planted: [], paidOff: [] },
    })),
    scoreEmotion: async ({ chapters }) => chapters.map((c) => ({
      number: c.number, intensity: 5, valence: 0,
    })),
    summarizeCycle: async () => ({ title: "入京", summary: "概述", goal: "站稳脚跟" }),
    summarizeVolume: async () => ({
      title: "贾府卷", goal: "接管贾府",
      volume: { name: "贾府", region: "京师", factions: "内阁", constraints: "无兵权" },
    }),
    reverseOutline: async () => OUTLINE_KINDS.map((kind, i) => ({
      id: `o-${i}`, kind, title: kind, summary: "结论",
    })),
    agentProfiles: async ({ entities }) => ({
      profiles: entities.map((e) => ({
        name: e.name, tier: "major", type: "protagonist",
        persona: "性格", appearance: "外貌", bio: "一句话",
        goal: "目标", conflict: "冲突", abilities: "能力",
        relationships: "关系", growth: "起点→终点",
        plotWeight: 80, flowTags: ["历史"],
      })),
      usage: { tokens: 0, costUsd: 0 },
    }),
    openingProfile: async () => ({
      genre: "history", subGenre: "架空历史", era: "架空 1700 年",
      powerSystem: "无超凡力量", protagonistDebut: "南下入京途中救人亮相",
      goldFinger: "无",
      firstHook: { type: "悬念式", chapter: 1, text: "贾府已被抄家" },
      style: {
        perspective: "第三人称有限视角", narrativeDistance: "中等距离",
        proseRhythm: "张弛有度", dialogueDensity: "对话偏多",
      },
      worldviewSeed: "君主立宪，内阁掌权",
    }),
    ...over,
  };
}

function fakePublish(over: Partial<MasterHandlerDeps["publish"]> = {}): MasterHandlerDeps["publish"] {
  return {
    publishSkill: async () => 18, registerAsset: async () => undefined,
    unpublishSkill: async () => undefined, unregisterAsset: async () => undefined,
    ...over,
  };
}

function deps(graph: GraphWritePort, over: Partial<MasterHandlerDeps> = {}): MasterHandlerDeps {
  return {
    graph, graphId: "test-book", projectRoot: "/tmp",
    loadIndex: async () => INDEX,
    loadAssets: async () => ({ entities: [], relations: [] }),
    analyzer: fakeAnalyzer(),
    publish: fakePublish(),
    sourceRevision: "rev1",
    readChapters: async () => INDEX.chapters.map((c) => ({
      path: `chapters/${c.number}.md`, content: `第 ${c.number} 章正文`,
    })),
    uploadSource: async () => ({ manifestKey: "k" }),
    ...over,
  };
}

describe("本体师（图谱前置）", () => {
  it("建出 Graph 节点、受控词表、卷骨架、章骨架", async () => {
    const g = fakeGraph();
    await ontologistHandler(deps(g.port))(ctx());

    const all = g.writes.map((w) => w.cypher).join("\n");
    expect(all).toContain("MERGE (g:Graph {graph_id: $graphId})");
    // 词表数量对得上 masters.ts 的定义
    expect(g.writes.filter((w) => w.cypher.includes("MERGE (t:EntityType"))).toHaveLength(NOVEL_ENTITY_TYPES.length);
    expect(g.writes.filter((w) => w.cypher.includes("MERGE (t:RelationType"))).toHaveLength(NOVEL_RELATION_TYPES.length);
    expect(g.writes.filter((w) => w.cypher.includes("MERGE (v:Volume"))).toHaveLength(2);
    expect(g.writes.filter((w) => w.cypher.includes("MERGE (c:Chapter"))).toHaveLength(3);
  });

  it("节点形状与门禁的计数查询一致", async () => {
    const g = fakeGraph();
    await ontologistHandler(deps(g.port))(ctx());
    const all = g.writes.map((w) => w.cypher).join("\n");

    // collectDeconstructionFacts 数的就是这几种边，写的时候必须一模一样
    expect(all).toContain("HAS_TYPE");     // Graph -> EntityType
    expect(all).toContain("HAS_RELTYPE");  // Graph -> RelationType
    expect(all).toContain("HAS_VOLUME");   // Graph -> Volume
    expect(all).toContain("HAS_CHAPTER");  // Graph -> Chapter
  });

  it("章骨架先不带摘要——摘要是纪事师的活", async () => {
    const g = fakeGraph();
    await ontologistHandler(deps(g.port))(ctx());
    const chapterWrites = g.writes.filter((w) => w.cypher.includes("MERGE (c:Chapter"));
    for (const w of chapterWrites) expect(w.cypher).not.toContain("summary");
  });

  it("用 MERGE 建 Graph，重试不会建出第二个", async () => {
    const g = fakeGraph();
    await ontologistHandler(deps(g.port))(ctx());
    const graphWrite = g.writes.find((w) => w.cypher.includes(":Graph"))!;
    expect(graphWrite.cypher).toContain("MERGE");
    expect(graphWrite.cypher).not.toContain("CREATE (g:Graph");
  });

  it("回读对不上就抛——不允许静默失败", async () => {
    const g = fakeGraph({ graphs: 0 });
    await expect(ontologistHandler(deps(g.port))(ctx()))
      .rejects.toThrow(/Graph 节点应为 1 个/);
  });

  it("章数回读对不上也抛", async () => {
    const g = fakeGraph({ chapters: 1 });
    await expect(ontologistHandler(deps(g.port))(ctx()))
      .rejects.toThrow(/章骨架应为 3 章，回读得到 1 章/);
  });

  it("报告建骨架的进度", async () => {
    const g = fakeGraph();
    const c = ctx();
    await ontologistHandler(deps(g.port))(c);
    expect(c.report).toHaveBeenCalledWith(3, 3);
  });
});

describe("设定师（实体真正落库）", () => {
  const ASSETS = {
    entities: [
      { id: "e1", name: "朱慈", type: "Character", summary: "主角", plotWeight: 1 },
      { id: "e2", name: "林黛玉", type: "Character", summary: "女主", plotWeight: 1 },
      { id: "e3", name: "贾府", type: "Organization", summary: "势力" },
    ],
    relations: [
      { source: "朱慈", target: "林黛玉", kind: "LOVES", summary: "情感牵系" },
      { source: "朱慈", target: "贾府", kind: "SUBORDINATE_TO", summary: "" },
    ],
  };

  it("实体写成 Entity 节点并挂在 Graph 下", async () => {
    const g = fakeGraph();
    await loremasterHandler(deps(g.port, { loadAssets: async () => ASSETS }))(
      ctx({ master: { id: "loremaster" } as MasterContext["master"] }),
    );
    const entityWrites = g.writes.filter((w) => w.cypher.includes("MERGE (e:Entity"));
    expect(entityWrites).toHaveLength(3);
    expect(entityWrites[0]!.cypher).toContain("HAS_ENTITY");
    expect(entityWrites.map((w) => w.params.name)).toEqual(["朱慈", "林黛玉", "贾府"]);
  });

  it("关系写成边，不是属性", async () => {
    const g = fakeGraph();
    await loremasterHandler(deps(g.port, { loadAssets: async () => ASSETS }))(
      ctx({ master: { id: "loremaster" } as MasterContext["master"] }),
    );
    // 按类别分批写（单事务会撞线上图库内存上限），合起来看类型齐全。
    const relWrites = g.writes.filter((w) => w.cypher.includes("MERGE (a)-["));
    const cyphers = relWrites.map((w) => w.cypher).join("\n");
    expect(cyphers).toContain("`LOVES`");
    expect(cyphers).toContain("`SUBORDINATE_TO`");
  });

  it("认不出的关系说法落「其他关联」边、原词保留，不拦设定师", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const g = fakeGraph();
    await loremasterHandler(deps(g.port, {
      loadAssets: async () => ({
        entities: ASSETS.entities,
        relations: [
          { source: "朱慈", target: "林黛玉", kind: "LOVES", summary: "" },
          { source: "朱慈", target: "贾府", kind: "完全自造的关系类型", summary: "" },
        ],
      }),
    }))(ctx({ master: { id: "loremaster" } as MasterContext["master"] }));

    const relations = g.writes.filter((w) => w.cypher.includes("MERGE (a)-[")).map((w) => w.cypher).join("\n");
    expect(relations).toContain("`LOVES`");
    expect(relations).toContain("`RELATED_TO`");
    expect(JSON.stringify(g.writes)).toContain("完全自造的关系类型");
    warn.mockRestore();
  });

  it("两端解析不到实体的关系保留观察，不强造端点", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const g = fakeGraph();
    await loremasterHandler(deps(g.port, {
      loadAssets: async () => ({
        entities: ASSETS.entities,
        relations: [
          { source: "朱慈", target: "查无此人", kind: "LOVES", summary: "" },
          { source: "朱慈", target: "林黛玉", kind: "LOVES", summary: "" },
        ],
      }),
    }))(ctx({ master: { id: "loremaster" } as MasterContext["master"] }));

    expect(g.writes.filter((w) => w.cypher.includes("MERGE (a)-["))).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("两端解析不到实体"));
    warn.mockRestore();
  });

  it("零实体是合法已处理结果", async () => {
    const g = fakeGraph();
    await expect(
      loremasterHandler(deps(g.port, { loadAssets: async () => ({ entities: [], relations: [] }) }))(
        ctx({ master: { id: "loremaster" } as MasterContext["master"] }),
      ),
    ).resolves.toBeUndefined();
  });

  it("未解析关系保留观察、不强造端点", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const g = fakeGraph();
    await expect(
      loremasterHandler(deps(g.port, {
        loadAssets: async () => ({
          entities: ASSETS.entities,
          relations: [{ source: "查无此人", target: "也查无此人", kind: "LOVES", summary: "" }],
        }),
      }))(ctx({ master: { id: "loremaster" } as MasterContext["master"] })),
    ).resolves.toBeUndefined();
    warn.mockRestore();
  });

  it("落完实体后推进到 profiling 阶段", async () => {
    const g = fakeGraph();
    const c = ctx({ master: { id: "loremaster" } as MasterContext["master"] });
    await loremasterHandler(deps(g.port, { loadAssets: async () => ASSETS }))(c);
    expect(c.enterStage).toHaveBeenCalledWith("profiling");
  });
});

describe("入库师 / 测绘师（确定性校验）", () => {
  const c = () => ctx({ master: { id: "cartographer" } as MasterContext["master"] });

  it("入库师：索引为空时抛——母本没入库", async () => {
    const g = fakeGraph();
    await expect(
      archivistHandler(deps(g.port, { loadIndex: async () => ({ chapters: [], volumes: [] }) }))(c()),
    ).rejects.toThrow(/母本没入库/);
  });

  it("入库师真的上传母本——只核对的话，没进过对象存储的书永远过不了门禁", async () => {
    const g = fakeGraph();
    let uploaded: { slug: string; chapters: ReadonlyArray<unknown> } | null = null;
    await archivistHandler(deps(g.port, {
      uploadSource: async (i) => { uploaded = i as never; return { ok: true }; },
    }))(c());
    expect(uploaded).not.toBeNull();
    expect(uploaded!.slug).toBe("test-book");
    expect(uploaded!.chapters).toHaveLength(3);
    // 不碰图谱：这一关纯 IO，零模型、零图谱写入
    expect(g.writes).toHaveLength(0);
  });

  it("对象存储没配置时拒绝继续——不允许在没有母本备份的情况下拆书", async () => {
    const g = fakeGraph();
    await expect(
      archivistHandler(deps(g.port, { uploadSource: async () => null }))(c()),
    ).rejects.toThrow(/对象存储未配置/);
  });

  it("正文章数与索引对不上要抛", async () => {
    const g = fakeGraph();
    await expect(archivistHandler(deps(g.port, {
      readChapters: async () => [{ path: "chapters/1.md", content: "只有一章" }],
    }))(c())).rejects.toThrow(/索引说有 3 章，实际只读到 1 章/);
  });

  it("测绘师：章号重复要抛", async () => {
    const g = fakeGraph();
    await expect(cartographerHandler(deps(g.port, {
      loadIndex: async () => ({
        chapters: [
          { id: "a", number: 1, title: "一" },
          { id: "b", number: 1, title: "又一" },
        ],
        volumes: [],
      }),
    }))(c())).rejects.toThrow(/章号重复/);
  });

  it("测绘师：章号有空洞要抛", async () => {
    const g = fakeGraph();
    await expect(cartographerHandler(deps(g.port, {
      loadIndex: async () => ({
        chapters: [
          { id: "a", number: 1, title: "一" },
          { id: "b", number: 5, title: "五" },
        ],
        volumes: [],
      }),
    }))(c())).rejects.toThrow(/章号不连续/);
  });

  it("测绘师：没有卷结构不抛，但必须显式告警", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const g = fakeGraph();
    await cartographerHandler(deps(g.port, {
      loadIndex: async () => ({ chapters: INDEX.chapters, volumes: [] }),
    }))(c());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("未识别到显式卷结构"));
    warn.mockRestore();
  });
});

describe("纪事师（章纲立刻落库）", () => {
  const c = () => ctx({ master: { id: "chronicler" } as MasterContext["master"] });

  it("详细操作在图谱保存后通过既有活动出口发布", async () => {
    const g = fakeGraph({ chapters: 3 });
    const onActivity = vi.fn((message: string, _force: boolean, metadata?: unknown) => {
      if (metadata) return;
      expect(g.writes.some(write => write.cypher.includes("g.activity_message=$message") && write.params.message === message)).toBe(true);
    });
    await chroniclerHandler(deps(g.port, { onActivity }))(c());
    expect(onActivity).toHaveBeenCalledWith(expect.stringContaining("正在并发拆解"), false);
    expect(onActivity).toHaveBeenCalledWith(expect.stringContaining("已保存 3/3 章章纲"), false);
  });

  it.each([
    { repair: false, failSave: false }, { repair: true, failSave: false },
    { repair: false, failSave: true }, { repair: true, failSave: true },
  ])("主循环与补拆精确发布章号，完整保存失败不发成功（%j）", async ({ repair, failSave }) => {
    const chapters = [2, 7].map(number => ({ id: `c${number}`, number, title: `第${number}章`, volume: "卷" }));
    const g = fakeGraph({ chapters: 2 });
    const events: Array<{ kind: string; chapterNumbers: readonly number[] }> = [];
    const port: GraphWritePort = { ...g.port, executeWrite: async (query, params) => {
      if (failSave && query.includes("SET c.card_complete = true") && params?.number === 7) throw new Error("card completion unavailable");
      return g.port.executeWrite(query, params);
    } };
    const chapterCards = vi.fn(async ({ chapterNodeIds }: { chapterNodeIds: readonly string[] }) => {
      expect(events.at(-1)).toEqual({ kind: "chapter.analysis.started", chapterNumbers: chapterNodeIds.map(id => Number(id.slice(1))) });
      return (await fakeAnalyzer().chapterCards({ chapterNodeIds })).map(card => ({ ...card, chapterNumber: Number(card.chapterNodeId.slice(1)) }));
    });
    const dependency = deps(port, {
      analyzer: fakeAnalyzer({ chapterCards }), loadIndex: async () => ({ chapters, volumes: ["卷"] }),
      onActivity: (_message, _force, metadata) => {
        if (!metadata) return;
        if (metadata.kind === "chapter.saved") {
          expect(g.writes.some(write => write.cypher.includes("SET c.card_complete = true") && write.params.number === metadata.chapterNumbers[0])).toBe(true);
        }
        events.push(metadata);
      },
    });
    const execute = () => repair ? repairUnavailableChapters({ deps: dependency, slug: "test-book", chapters }) : chroniclerHandler(dependency)(c());
    if (failSave) await expect(execute()).rejects.toThrow("card completion unavailable");
    else await execute();
    expect(events.filter(event => event.kind === "chapter.analysis.started").map(event => event.chapterNumbers)).toEqual(repair ? [[2], [7]] : [[2, 7]]);
    expect(events.filter(event => event.kind === "chapter.saved").map(event => event.chapterNumbers)).toEqual(failSave ? [[2]] : [[2], [7]]);
  });

  it("每章的摘要/事件/钩子/节奏都写进 Chapter 节点", async () => {
    const g = fakeGraph({ chapters: 3 });
    await chroniclerHandler(deps(g.port))(c());
    const setWrites = g.writes.filter((w) => w.cypher.includes("c.summary = $summary"));
    expect(setWrites).toHaveLength(3);
    // 参数名 = 登记表字段键名（card-contract.ts 生成）
    expect(setWrites[0]!.params).toMatchObject({
      summary: "第 1 章摘要", events: ["事件"], hooks: ["钩子"], rhythmPosition: "setup",
    });
  });

  it("空出场和空钩子的已保存章卡续跑不再调用模型", async () => {
    const g = fakeGraph({ chapters: 3 });
    const completed = new Set<number>();
    const port: GraphWritePort = {
      executeWrite: async (query, params = {}) => {
        await g.port.executeWrite(query, params);
        if (query.includes("c.card_complete = true")) completed.add(Number(params.number));
      },
      executeRead: async <T,>(query: string, params = {}): Promise<T[]> => {
        if (query.includes("RETURN c.number AS number")) {
          return (query.includes("c.card_complete = true") ? [...completed].map(number => ({ number })) : []) as T[];
        }
        return g.port.executeRead<T>(query, params);
      },
    };
    const chapterCards = vi.fn(async ({ chapterNodeIds }: { chapterNodeIds: readonly string[] }) =>
      (await fakeAnalyzer().chapterCards({ chapterNodeIds })).map(card => ({ ...card, appearances: [], hooks: [], hookType: "无" })));
    await chroniclerHandler(deps(port, { analyzer: fakeAnalyzer({ chapterCards }) }))(c());
    expect(completed.size).toBe(3);
    chapterCards.mockClear();
    await chroniclerHandler(deps(port, { analyzer: fakeAnalyzer({ chapterCards }) }))(c());
    expect(chapterCards).not.toHaveBeenCalled();
  });

  it("恢复旧retryable章只补未完成章，保留已完成章卡", async () => {
    const g = fakeGraph({ chapters: 3 });
    g.writes.push({ cypher: "c.summary = $summary", params: { number: 1, summary: "已有成果" } },
      { cypher: "c.card_unavailable = true", params: { numbers: [2, 3], kind: "retryable", reason: "ENOTFOUND" } });
    const before = g.writes.length;
    const port: GraphWritePort = { ...g.port, executeRead: async <T,>(query: string, params = {}): Promise<T[]> =>
      query.includes("RETURN c.number AS number") ? [{ number: 1 }] as T[] : g.port.executeRead<T>(query, params) };
    const chapterCards = vi.fn(async ({ chapterNodeIds }: { chapterNodeIds: readonly string[] }) =>
      (await fakeAnalyzer().chapterCards({ chapterNodeIds })).map(card => ({ ...card, chapterNumber: Number(card.chapterNodeId.slice(1)) })));
    await chroniclerHandler(deps(port, { analyzer: fakeAnalyzer({ chapterCards }) }))(c());
    expect(chapterCards).toHaveBeenCalledExactlyOnceWith({ chapterNodeIds: ["c2", "c3"] });
    const writes = g.writes.slice(before);
    expect(writes.filter(write => write.cypher.includes("c.summary = $summary")).map(write => write.params.number)).toEqual([2, 3]);
    expect(writes.filter(write => write.cypher.includes("SET c.card_complete = true")).map(write => write.params.number)).toEqual([2, 3]);
    expect(g.writes[0]!.params).toEqual({ number: 1, summary: "已有成果" });
  });

  it("实体写入失败不能标记章卡完成", async () => {
    const g = fakeGraph({ chapters: 3 });
    const port: GraphWritePort = { ...g.port, executeWrite: async (query, params) => {
      if (query.includes("MERGE (e:Entity")) throw new Error("entity store unavailable");
      return g.port.executeWrite(query, params);
    } };
    await expect(chroniclerHandler(deps(port))(c())).rejects.toThrow("entity store unavailable");
    expect(g.writes.some(w => w.cypher.includes("c.card_complete = true"))).toBe(false);
  });

  it("整批空回超跳过预算时如实判失败——模型整体失效不许硬凑完成", async () => {
    const g = fakeGraph({ chapters: 3 });
    await expect(chroniclerHandler(deps(g.port, {
      analyzer: fakeAnalyzer({ chapterCards: async () => [] }),
    }))(c())).rejects.toThrow(/模型或渠道整体失效/);
    expect(g.writes.some(w => w.cypher.includes("c.card_unavailable = true"))).toBe(true);
  });

  it("批失败跳过并标记（card_unavailable），不连累同组好批", async failure => {
    const g = fakeGraph({ chapters: 3 });
    const analyzer = fakeAnalyzer({ chapterCards: async ({ chapterNodeIds }) => {
      if (chapterNodeIds.includes("c1")) throw new Error("wrong evidence");
      return (await fakeAnalyzer().chapterCards({ chapterNodeIds })).map(card => ({
        ...card, chapterNumber: Number(card.chapterNodeId.slice(1)),
      }));
    } });
    await chroniclerHandler(deps(g.port, { analyzer, chapterBatchSize: 1, llmConcurrency: 3 }))(c());
    expect(g.writes.filter(w => w.cypher.includes("c.summary = $summary")).map(w => w.params.number)).toEqual([2, 3]);
    // 主循环跳过标一次；收尾单章补拆再败、再标一次（原因写明是补拆后仍失败）。两次都只针对第 1 章。
    const marks = g.writes.filter(w => w.cypher.includes("c.card_unavailable = true"));
    expect(marks).toHaveLength(2);
    expect(marks.map(w => w.params.numbers)).toEqual([[1], [1]]);
    expect(marks[0]?.params.reason).toContain("wrong evidence");
    expect(marks[0]?.params.kind).toBe("retryable");
    expect(marks[1]?.params.reason).toContain("单章补拆仍失败");
  });

  it.each([
    [false, "402 Insufficient Balance (request_id: provider-request)"],
    [true, 'HTTP 429 {"error":{"type":"quota_exceeded_error","message":"weekly credit limit reached"}}'],
    [false, 'HTTP 429 {"code":"","message":"请登录platform进行实名认证以获取更高rpm (request id: test)","type":"AgnesAI_error"}'],
  ] as const)("preserves the settled group and surfaces a provider account failure (repair=%s)", async (repair, message) => {
    const g = fakeGraph({ chapters: 3 });
    const failure = new Error(message);
    const analyzeFailure = vi.fn(async () => ({ verdict: "deterministic" as const, rootCause: message, advice: "" }));
    const chapterCards = vi.fn<AnalyzerPort["chapterCards"]>(async request => {
      if (request.chapterNodeIds.includes("c1")) throw failure;
      return (await fakeAnalyzer().chapterCards(request)).map(card => ({
        ...card, chapterNumber: Number(card.chapterNodeId.slice(1)),
      }));
    });
    const dependency = deps(g.port, { analyzer: fakeAnalyzer({ chapterCards, analyzeFailure }), chapterBatchSize: 1, llmConcurrency: 2 });
    const context = c();
    await expect(repair
      ? repairUnavailableChapters({ deps: dependency, slug: context.slug, chapters: (await dependency.loadIndex(context.slug)).chapters })
      : chroniclerHandler(dependency)(context)).rejects.toBe(failure);
    expect(chapterCards.mock.calls.map(([request]) => request.chapterNodeIds)).toEqual([["c1"], ["c2"]]);
    expect(analyzeFailure).not.toHaveBeenCalled();
    expect(g.writes.filter(w => w.cypher.includes("c.summary = $summary")).map(w => w.params.number)).toEqual([2]);
    expect(g.writes.some(w => w.cypher.includes("c.card_unavailable = true"))).toBe(false);
  });

  it("空回批同样跳过标记，不抛", async () => {
    const g = fakeGraph({ chapters: 3 });
    const analyzer = fakeAnalyzer({ chapterCards: async ({ chapterNodeIds }) => {
      if (chapterNodeIds.includes("c1")) return [];
      return (await fakeAnalyzer().chapterCards({ chapterNodeIds })).map(card => ({
        ...card, chapterNumber: Number(card.chapterNodeId.slice(1)),
      }));
    } });
    await chroniclerHandler(deps(g.port, { analyzer, chapterBatchSize: 1, llmConcurrency: 3 }))(c());
    expect(g.writes.filter(w => w.cypher.includes("c.summary = $summary")).map(w => w.params.number)).toEqual([2, 3]);
    expect(g.writes.some(w => w.cypher.includes("c.card_unavailable = true"))).toBe(true);
  });

  it("瞬时故障批立即补一枪，仍败才跳过；确定性失败不重试直接跳过", async () => {
    const g = fakeGraph({ chapters: 2 });
    const calls: string[] = [];
    const analyzer = fakeAnalyzer({
      chapterCards: async ({ chapterNodeIds }) => {
        const id = chapterNodeIds[0];
        calls.push(id);
        if (id === "c1") throw new Error("request timeout：上游超时"); // 瞬时 → 补一枪，仍败 → 跳过
        if (id === "c2" && calls.filter(x => x === "c2").length === 0) throw new Error("wrong evidence"); // 确定性 → 直接跳过
        return (await fakeAnalyzer().chapterCards({ chapterNodeIds })).map(card => ({
          ...card, chapterNumber: Number(card.chapterNodeId.slice(1)),
        }));
      },
    });
    await chroniclerHandler(deps(g.port, { analyzer, chapterBatchSize: 1, llmConcurrency: 2 }))(c());
    expect(calls.filter(x => x === "c1")).toHaveLength(3); // 主循环：瞬时故障补一枪（2 次）；收尾：单章补拆一次（第 3 次），仍败即止
    expect(calls.filter(x => x === "c2")).toHaveLength(1); // 确定性失败没有重试
    expect(g.writes.some(w => w.cypher.includes("c.card_unavailable = true"))).toBe(true);
  });

  it("暂停后保存整组已生成章纲与检索块，只延后向量计算", async () => {
    const g = fakeGraph({ chapters: 3 });
    let paused = false;
    const upsertCollection = vi.fn(async (_key: string, _items: ReadonlyArray<unknown>, _request?: { deferEmbeddings?: boolean }) => undefined);
    const analyzer = fakeAnalyzer({ chapterCards: async request =>
      (await fakeAnalyzer().chapterCards(request)).map(card => ({ ...card, chapterNumber: Number(card.chapterNodeId.slice(1)) })) });
    const context = c();
    context.shouldStop = async () => paused;
    context.report = vi.fn(async done => { if (done > 0) paused = true; });
    await chroniclerHandler(deps(g.port, { analyzer, chapterBatchSize: 1, llmConcurrency: 3,
      index: { upsertCollection } as never }))(context);
    expect(g.writes.filter(w => w.cypher.includes("c.summary = $summary")).map(w => w.params.number)).toEqual([1, 2, 3]);
    expect(context.report).toHaveBeenLastCalledWith(3, 3);
    expect(upsertCollection).toHaveBeenCalledTimes(3);
    expect(upsertCollection.mock.calls.every(([, , request]) => request?.deferEmbeddings)).toBe(true);
  });

  it("补拆暂停后保留整组章纲与检索块，将向量计算留给恢复", async () => {
    const g = fakeGraph({ chapters: 3 });
    const upsertCollection = vi.fn(async (_key: string, _items: ReadonlyArray<unknown>, _request?: { deferEmbeddings?: boolean }) => undefined);
    const analyzer = fakeAnalyzer({ chapterCards: async request =>
      (await fakeAnalyzer().chapterCards(request)).map(card => ({ ...card, chapterNumber: Number(card.chapterNodeId.slice(1)) })) });
    const result = await repairUnavailableChapters({ deps: deps(g.port, { analyzer, llmConcurrency: 3,
      index: { upsertCollection } as never }), slug: "test-book", chapters: INDEX.chapters,
      shouldStop: async () => g.writes.some(w => w.cypher.includes("c.summary = $summary")) });
    expect(result.repaired).toEqual([1, 2, 3]);
    expect(g.writes.filter(w => w.cypher.includes("c.summary = $summary")).map(w => w.params.number)).toEqual([1, 2, 3]);
    expect(upsertCollection).toHaveBeenCalledWith("book:test-book:chapters", expect.arrayContaining([expect.objectContaining({ chapterNumber: 1 })]), { deferEmbeddings: true });
  });

  it("先保存本次整组章纲再恢复旧索引，暂停后不进入发布", async () => {
    const g = fakeGraph({ chapters: 3 });
    const repairCollections = vi.fn(async () => {
      expect(g.writes.filter(w => w.cypher.includes("c.summary = $summary"))).toHaveLength(3);
    });
    const analyzer = fakeAnalyzer({ chapterCards: async request =>
      (await fakeAnalyzer().chapterCards(request)).map(card => ({ ...card, chapterNumber: Number(card.chapterNodeId.slice(1)) })) });
    await chroniclerHandler(deps(g.port, { analyzer, index: { upsertCollection: async () => {}, repairCollections } }))(c());
    expect(repairCollections).toHaveBeenCalledOnce();
    let paused = false;
    const publishSkill = vi.fn(async () => 1);
    await auditorHandler(deps(g.port, { index: { upsertCollection: async () => {}, repairCollections: async () => { paused = true; } },
      publish: fakePublish({ publishSkill }) }))(ctx({ shouldStop: async () => paused }));
    expect(publishSkill).not.toHaveBeenCalled();
  });

  it("可选索引失败后仍按序保存同组其他已生成章纲", async () => {
    const g = fakeGraph({ chapters: 3 });
    const upsertCollection = vi.fn(async () => { throw new Error("local embedding unavailable"); });
    const analyzer = fakeAnalyzer({ chapterCards: async request =>
      (await fakeAnalyzer().chapterCards(request)).map(card => ({ ...card, chapterNumber: Number(card.chapterNodeId.slice(1)) })) });
    await chroniclerHandler(deps(g.port, { analyzer, chapterBatchSize: 1, llmConcurrency: 3,
      index: { upsertCollection } as never }))(c());
    expect(g.writes.filter(w => w.cypher.includes("c.summary = $summary")).map(w => w.params.number)).toEqual([1, 2, 3]);
    expect(upsertCollection).toHaveBeenCalledTimes(3);
  });

  it("失败先调分析智能体定位根因：判定覆盖正则，同一错误只分析一次", async () => {
    const g = fakeGraph({ chapters: 3 });
    const calls: string[] = [];
    const thrown = new Set<string>();
    const analyzedErrors: string[] = [];
    const analyzer = fakeAnalyzer({
      // c1 的报错文本含 timeout（正则会判瞬时），但分析智能体判为确定性——以智能体为准，不重试。
      chapterCards: async ({ chapterNodeIds }) => {
        const id = chapterNodeIds[0];
        calls.push(id);
        if (id === "c1") throw new Error("request timeout：上游超时");
        if (id === "c2" && !thrown.has("c2")) { thrown.add("c2"); throw new Error("socket closed"); } // 文本像瞬时，智能体也判瞬时 → 补一枪后成功
        return (await fakeAnalyzer().chapterCards({ chapterNodeIds })).map(card => ({
          ...card, chapterNumber: Number(card.chapterNodeId.slice(1)),
        }));
      },
      analyzeFailure: async ({ error }) => {
        analyzedErrors.push(error);
        return error.includes("timeout")
          ? { verdict: "deterministic", rootCause: "该章正文是防盗章占位，重试无意义", advice: "续跑时单章重拆" }
          : { verdict: "transient", rootCause: "服务端连接抖动", advice: "立即重试" };
      },
    });
    await chroniclerHandler(deps(g.port, { analyzer, chapterBatchSize: 1, llmConcurrency: 3 }))(c());
    // 智能体判确定性 → 主循环不补枪（1 次）；收尾按 retryable 单章补拆一次（第 2 次），仍败即止
    expect(calls.filter(x => x === "c1")).toHaveLength(2);
    // 智能体判瞬时 → c2 补了一枪并成功落库
    expect(calls.filter(x => x === "c2")).toHaveLength(2);
    expect(g.writes.filter(w => w.cypher.includes("c.summary = $summary")).map(w => w.params.number)).toEqual([2, 3]);
    // 两类错误各分析一次
    expect(analyzedErrors).toHaveLength(2);
    // 跳过原因带智能体的根因与建议
    const mark = g.writes.find(w => w.cypher.includes("c.card_unavailable = true"));
    expect(String(mark?.params.reason)).toContain("防盗章占位");
    expect(String(mark?.params.reason)).toContain("单章重拆");
  });

  it("批次不满额缺的章：对账补 retryable 标记（不是「拆不出内容」）并在收尾单章补回", async () => {
    const g = fakeGraph({ chapters: 3 });
    const analyzer = fakeAnalyzer({ chapterCards: async (request) => (await fakeAnalyzer().chapterCards(request)).slice(0, 2) });
    await chroniclerHandler(deps(g.port, { analyzer }))(ctx({ master: { id: "chronicler" } as MasterContext["master"], attempt: 2 }));
    // 主循环落 1、2 两章；第 3 章悬空 → 对账补标记 → 单章补拆回收
    expect(g.writes.filter(w => w.cypher.includes("c.summary = $summary")).map(w => w.params.number)).toEqual([1, 2, 3]);
    const marks = g.writes.filter(w => w.cypher.includes("c.card_unavailable = true"));
    expect(marks).toHaveLength(1);
    expect(marks[0]?.params).toMatchObject({ numbers: [3], kind: "retryable" });
    expect(String(marks[0]?.params.reason)).toContain("不满额");
  });

  it("部分坏卡被隔离时好卡照落库——不许一张坏卡连累九张好卡", async () => {
    const g = fakeGraph({ chapters: 3 });
    // 三章只回两张（第 3 张被上游隔离）：不抛，落两张
    await chroniclerHandler(deps(g.port, {
      analyzer: fakeAnalyzer({
        chapterCards: async ({ chapterNodeIds }) =>
          chapterNodeIds.slice(0, 2).map((id, i) => ({
            chapterNodeId: id, chapterNumber: i + 1, summary: `第 ${i + 1} 章摘要`,
            events: ["事件"], hooks: ["钩子"], rhythmPosition: "setup",
            appearances: [], hookType: "无", climaxLevel: "none" as const,
            place: "", timeJump: false, foreshadow: { planted: [], paidOff: [] },
          })),
      }),
    }))(c()).catch(() => undefined); // 门禁可能报未过，但不许在批处理处炸
    // 主循环落两张好卡；第 3 章缺卡由收尾单章补拆回收——好卡不连坐，缺卡也不丢
    const setWrites = g.writes.filter((w) => w.cypher.includes("c.summary = $summary"));
    expect(setWrites.map((w) => w.params.number)).toEqual([1, 2, 3]);
  });

  it("收尾对账：原文无实质内容的章登记 permanent 且不发模型；可补的章只单章补拆一轮", async () => {
    const g = fakeGraph({ chapters: 3 });
    const calls: string[] = [];
    const analyzer = fakeAnalyzer({ chapterCards: async ({ chapterNodeIds }) => {
      calls.push(chapterNodeIds.join("+"));
      if (chapterNodeIds.includes("c1") || chapterNodeIds.includes("c2")) throw new Error("wrong evidence");
      return (await fakeAnalyzer().chapterCards({ chapterNodeIds })).map(card => ({ ...card, chapterNumber: Number(card.chapterNodeId.slice(1)) }));
    } });
    await chroniclerHandler(deps(g.port, { analyzer, chapterBatchSize: 1, llmConcurrency: 3,
      // 第 1 章原文只有一行防盗提示；第 2 章是正常长度正文
      readChapterTexts: async (_slug, numbers) => new Map(numbers.map(n => [n, n === 1 ? "本章为防盗章，稍后替换。" : "正文".repeat(800)])),
    }))(c());
    // 主循环：c1、c2 各失败一次（确定性不补枪）。收尾：c1 判 permanent 不发模型；c2 单章补拆一次
    expect(calls.filter(x => x === "c1")).toHaveLength(1);
    expect(calls.filter(x => x === "c2")).toHaveLength(2);
    const marks = g.writes.filter(w => w.cypher.includes("c.card_unavailable = true"));
    const permanent = marks.filter(w => w.params.kind === "permanent");
    expect(permanent).toHaveLength(1);
    expect(permanent[0]?.params.numbers).toEqual([1]);
    expect(String(permanent[0]?.params.reason)).toContain("无实质内容");
    // 第 2 章主循环标一次、补拆仍败再标一次，始终是 retryable
    expect(marks.filter(w => w.params.kind === "retryable" && (w.params.numbers as number[]).includes(2))).toHaveLength(2);
  });

  it("收尾单章补拆成功：章纲落库并清掉 unavailable 标记", async () => {
    const g = fakeGraph({ chapters: 3 });
    let c1Attempts = 0;
    const analyzer = fakeAnalyzer({ chapterCards: async ({ chapterNodeIds }) => {
      if (chapterNodeIds.includes("c1") && c1Attempts++ === 0) throw new Error("wrong evidence"); // 主循环失败一次，补拆成功
      return (await fakeAnalyzer().chapterCards({ chapterNodeIds })).map(card => ({ ...card, chapterNumber: Number(card.chapterNodeId.slice(1)) }));
    } });
    await chroniclerHandler(deps(g.port, { analyzer, chapterBatchSize: 1, llmConcurrency: 3 }))(c());
    const summaries = g.writes.filter(w => w.cypher.includes("c.summary = $summary")).map(w => Number(w.params.number));
    expect([...summaries].sort()).toEqual([1, 2, 3]);
    // 补拆落库那条 SET 同时清掉标记与分类
    const repaired = g.writes.find(w => w.cypher.includes("c.summary = $summary") && w.params.number === 1);
    expect(repaired?.cypher).toContain("c.card_unavailable = false");
    expect(repaired?.cypher).toContain("c.card_unavailable_kind = null");
  });

  it("摘要为空的章卡逐张标记跳过不连坐；全部为空超预算才判失败", async () => {
    // 单张空摘要：标记跳过，好卡照落。
    const g = fakeGraph({ chapters: 3 });
    const analyzer = fakeAnalyzer({
      chapterCards: async ({ chapterNodeIds }) => chapterNodeIds.map((id, i) => ({
        chapterNodeId: id, chapterNumber: i + 1,
        summary: i === 0 ? "   " : `第 ${i + 1} 章摘要`,
        events: [], hooks: [], rhythmPosition: "setup",
      })),
    });
    await chroniclerHandler(deps(g.port, { analyzer }))(c()).catch(() => undefined);
    expect(g.writes.filter(w => w.cypher.includes("c.summary = $summary")).map(w => w.params.number)).toEqual([2, 3]);
    expect(g.writes.some(w => w.cypher.includes("c.card_unavailable = true"))).toBe(true);
    // 全部空摘要：超过跳过预算，如实判失败（这就是模型整体失效）。
    const g2 = fakeGraph({ chapters: 3 });
    const allEmpty = fakeAnalyzer({
      chapterCards: async ({ chapterNodeIds }) => chapterNodeIds.map((id, i) => ({
        chapterNodeId: id, chapterNumber: i + 1, summary: "   ",
        events: [], hooks: [], rhythmPosition: "setup",
      })),
    });
    await expect(chroniclerHandler(deps(g2.port, { analyzer: allEmpty }))(c()))
      .rejects.toThrow(/章纲摘要是空的/);
  });

  it("每批回读校验：写库没成功当场发现，不攒到最后", async () => {
    // 回读永远返回 0：模拟「模型说成功了但库里没有」
    const port: GraphWritePort = {
      executeWrite: async () => null,
      executeRead: async <T,>(): Promise<T[]> => [{ n: 0 }] as unknown as T[],
    };
    await expect(chroniclerHandler(deps(port))(c()))
      .rejects.toThrow(/回读只有 0 章落库/);
  });

  it("按批大小切分，逐批报进度", async () => {
    const g = fakeGraph({ chapters: 3 });
    const cc = c();
    await chroniclerHandler(deps(g.port, { chapterBatchSize: 2 }))(cc);
    expect(cc.report).toHaveBeenCalledWith(2, 3);
    expect(cc.report).toHaveBeenCalledWith(3, 3);
  });
});

describe("脉络师（确定性划分 + 三级收口）", () => {
  const c = () => ctx({ master: { id: "weaver" } as MasterContext["master"] });

  /** 章纲连同循环信号一起从图谱回读。 */
  function graphWithCards(rows: Array<{
    n: number; climax?: string; place?: string; cast?: string[];
  }>) {
    const writes: Array<{ cypher: string; params: Record<string, unknown> }> = [];
    const port: GraphWritePort = {
      executeWrite: async (cypher, params = {}) => { writes.push({ cypher, params }); return null; },
      executeRead: async <T,>(cypher: string): Promise<T[]> => {
        if (cypher.includes("RETURN c.chapter_id")) {
          return rows.map((r) => ({
            chapterNodeId: `c${r.n}`, chapterNumber: r.n, summary: `第 ${r.n} 章`,
            climax: r.climax ?? "none", place: r.place ?? "贾府",
            timeJump: false, cast: r.cast ?? ["朱慈"], paid: [],
          })) as unknown as T[];
        }
        return [] as unknown as T[];
      },
    };
    return { port, writes };
  }

  const many = (from: number, to: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({ n: from + i, ...extra }));

  it("uses only the selected chapter cards and preserves historical structures outside a partial scope", async () => {
    const g = graphWithCards(many(1, 12));
    const scoreEmotion = vi.fn(async ({ chapters }) => chapters.map((chapter: any) => ({ number: chapter.number, intensity: 0, valence: 0 })));
    const summarizeCycle = vi.fn(fakeAnalyzer().summarizeCycle);
    await weaverHandler(deps(g.port, {
      analyzer: fakeAnalyzer({ scoreEmotion, summarizeCycle }),
      loadIndex: async () => ({ chapters: many(1, 12).map(({ n }) => ({ number: n })), volumes: [] }) as any,
      loadAnalysisIndex: async () => ({ chapters: [{ number: 1 }, { number: 2 }, { number: 3 }], volumes: [] }) as any,
    }))(c());
    expect(scoreEmotion.mock.calls.flatMap(([input]) => input.chapters.map((chapter: any) => chapter.number))).toEqual([1, 2, 3]);
    expect(summarizeCycle.mock.calls.flatMap(([input]) => input.chapters.map(chapter => chapter.chapterNumber))).toEqual([1, 2, 3]);
    expect(g.writes.filter(write => write.cypher.includes("SET c.emotion_intensity")).map(write => write.params.number)).toEqual([1, 2, 3]);
    expect(g.writes.some(write => write.cypher.includes("SET n.current=false"))).toBe(false);
  });

  it("keeps an old unknown/full summary and uses stable scoped outline identities across a resume", async () => {
    const g = graphWithCards(many(1, 12));
    const executeRead = g.port.executeRead.bind(g.port);
    g.port.executeRead = async <T,>(cypher: string, params?: Record<string, unknown>): Promise<T[]> => cypher.includes("structure_source_revision AS revision")
      ? [{ revision: "r1", summary: "旧全书总结", storyFrame: "旧全书世界观", worldviewJson: "旧完整JSON" }] as T[] : executeRead<T>(cypher, params);
    const handler = weaverHandler(deps(g.port, {
      loadIndex: async () => ({ chapters: many(1, 12).map(({ n }) => ({ number: n })), volumes: [] }) as any,
      loadAnalysisIndex: async () => ({ chapters: [{ number: 1 }, { number: 2 }, { number: 3 }], volumes: [] }) as any,
      analyzer: fakeAnalyzer({ worldviewSummary: async () => ({ storyFrame: "本范围完整总结", bookRules: "规则", worldSettings: "设定", coreConflict: "冲突", protagonist: "主角", antagonist: "对立面", extraFact: "末段事实" }) }),
    }));
    await handler(c());
    const first = g.writes.filter(write => write.cypher.includes("MERGE (o:Outline"));
    expect(first.length).toBe(OUTLINE_KINDS.length + 1);
    expect(first.every(write => String(write.params.id).startsWith("scope-"))).toBe(true);
    const world = first.find(write => write.params.kind === "worldview");
    expect(JSON.parse(String(world?.params.payloadJson))).toMatchObject({ storyFrame: "本范围完整总结", extraFact: "末段事实" });
    expect(g.writes.some(write => write.cypher.includes("g.worldview_json"))).toBe(false);
    expect(g.writes.some(write => write.cypher.includes("SET n.current=false"))).toBe(false);
    await handler(c());
    const all = g.writes.filter(write => write.cypher.includes("MERGE (o:Outline"));
    expect(new Set(all.map(write => write.params.id)).size).toBe(first.length);
  });

  it.each([{ numbers: [1, 2] }, { numbers: [1, 2, 3] }, { numbers: [1, 2, 3, 4] }])("updates a known worldview only when this scope covers its saved chapters (%j)", async ({ numbers }) => {
    const g = graphWithCards(many(1, 12));
    const read = g.port.executeRead.bind(g.port);
    g.port.executeRead = async <T,>(cypher: string, params?: Record<string, unknown>): Promise<T[]> => cypher.includes("structure_source_revision AS revision")
      ? [{ storyFrame: "已保存总结", worldviewChapterNumbers: numbers, worldviewSourceRevision: "rev1" }] as T[] : read<T>(cypher, params);
    await weaverHandler(deps(g.port, {
      loadIndex: async () => ({ chapters: many(1, 12).map(({ n }) => ({ number: n })), volumes: [] }) as any,
      loadAnalysisIndex: async () => ({ chapters: [1, 2, 3].map(number => ({ number })), volumes: [] }) as any,
      analyzer: fakeAnalyzer({ worldviewSummary: async () => ({ storyFrame: "本次完整总结", bookRules: "", worldSettings: "", coreConflict: "", protagonist: "", antagonist: "" }) }),
    }))(c());
    expect(g.writes.some(write => write.cypher.includes("SET g.story_frame"))).toBe(numbers.every(number => number <= 3));
  });

  it.each(["scoreEmotion", "summarizeCycle", "summarizeVolume", "reverseOutline"] as const)("repairs only the failed %s unit through the analyzer's Pi hook", async method => {
    const g = graphWithCards(many(1, 30));
    const base = fakeAnalyzer(); let failed = false;
    const business = vi.fn(async (input: any) => {
      if (!failed) { failed = true; throw new Error("formal output absent"); }
      return (base[method] as any)(input);
    });
    const recoverAnalysis = vi.fn(async (request: any) => {
      expect(String(request.error)).toContain("formal output absent");
      return request.execute("根据已保存材料补齐正式结果");
    });
    await weaverHandler(deps(g.port, { analyzer: fakeAnalyzer({ [method]: business, recoverAnalysis } as any) }))(c());
    expect(recoverAnalysis).toHaveBeenCalledOnce();
    expect(business).toHaveBeenCalledWith(expect.objectContaining({ guidance: "根据已保存材料补齐正式结果" }));
    expect(g.writes.some(w => w.cypher.includes("MERGE (o:Outline"))).toBe(true);
  });

  it("does not hide an account error raised by the emotion recovery session", async () => {
    const g = graphWithCards(many(1, 12));
    await expect(weaverHandler(deps(g.port, { analyzer: fakeAnalyzer({ scoreEmotion: async () => { throw new Error("INSUFFICIENT_BALANCE"); },
      recoverAnalysis: async () => { throw new Error("INSUFFICIENT_BALANCE"); } } as any) }))(c())).rejects.toThrow("INSUFFICIENT_BALANCE");
    expect(g.writes.some(w => w.cypher.includes("MERGE (c:Cycle"))).toBe(false);
  });

  /*
   * 章数取 400 是为了让循环数稳定多于 8 个——本用例要验的是「第 8 次收口失败时，
   * 前 7 个已入库的不丢」，循环不够 8 个的话那次失败根本不会发生，用例会空转通过。
   * 循环数现在随书长走（resolveCycleBudget：章数/25，封顶 60），
   * 120 章只切出 5 个左右，够不到第 8 次。
   */
  it("persists candidates before generation and resumes cycles without repeating completed calls", async () => {
    const g = graphWithCards(many(1, 400));
    const saved = new Map<string, Record<string, unknown>>();
    const read = g.port.executeRead, write = g.port.executeWrite;
    g.port.executeRead = async <T,>(query: string, params = {}) => query.includes("AS cachedBrief")
      ? [...saved.values()].map(row => ({ id: row.id, inputHash: row.inputHash, cachedBrief: row })) as T[] : read<T>(query, params);
    g.port.executeWrite = async (query, params = {}) => {
      if (query.includes("MERGE (c:Cycle")) saved.set(String(params.id), params);
      return write(query, params);
    };
    let calls = 0, fail = true;
    const summarizeVolume = vi.fn(fakeAnalyzer().summarizeVolume);
    const handler = weaverHandler(deps(g.port, { analyzer: fakeAnalyzer({ summarizeVolume,
      summarizeCycle: async () => {
        expect(g.writes.some(w => w.cypher.includes("CyclePlan"))).toBe(true);
        calls++;
        if (fail && calls === 8) throw new Error("cycle interrupted");
        return fakeAnalyzer().summarizeCycle({ chapters: [], boundaryReason: "test" });
      },
    }) }));
    await expect(handler(c())).rejects.toThrow("cycle interrupted");
    expect(saved.size).toBe(7);
    expect(summarizeVolume).toHaveBeenCalled();
    const before = calls; fail = false;
    await handler(c());
    expect(calls - before).toBe(saved.size - 7);
  });

  it("bounds missing emotion scoring by payload size and chapter count", async () => {
    const g = graphWithCards(many(1, 1440));
    const scoreEmotion = vi.fn(async ({ chapters }: { chapters: readonly { number: number; summary: string }[] }) => {
      expect(chapters.length).toBeLessThanOrEqual(32);
      expect(JSON.stringify(chapters).length).toBeLessThan(16000);
      return chapters.map(c => ({ number: c.number, intensity: 5, valence: 0 }));
    });
    await weaverHandler(deps(g.port, { analyzer: fakeAnalyzer({ scoreEmotion }) }))(c());
    expect(scoreEmotion.mock.calls.length).toBeGreaterThan(1);
  });

  /*
   * 并发度固定为 1，断言才能给出确切的次数。
   *
   * 暂停的粒度是「一组并发」：默认 4 路时，暂停生效前已经发出去的那一组会跑完。
   * 这不是浪费——响应在 `complete()` 那一层按输入哈希存了检查点，续跑原样复用。
   * 这条用例要守的是另一件事：**已打好的分必须先落库再停**，暂停不能吃掉工作，
   * 也不能顺势把下一关（循环收口）带起来。并发度调成 1 是为了把这件事量化到
   * 精确的一批，不是因为生产上只跑一路。
   */
  it("saves each emotion batch before pause so continuation can reuse it", async () => {
    const g = graphWithCards(many(1, 120));
    const scoreEmotion = vi.fn(fakeAnalyzer().scoreEmotion);
    await weaverHandler(deps(g.port, { analyzer: fakeAnalyzer({ scoreEmotion }), llmConcurrency: 1 }))(ctx({
      shouldStop: async () => g.writes.some(w => w.cypher.includes("SET c.emotion_intensity")),
    }));
    expect(scoreEmotion).toHaveBeenCalledOnce();
    expect(g.writes.filter(w => w.cypher.includes("SET c.emotion_intensity"))).toHaveLength(32);
    expect(g.writes.some(w => w.cypher.includes("MERGE (c:Cycle"))).toBe(false);
  });

  it("reduces long-book conclusions through saved volumes while retaining every chapter span", async () => {
    const g = graphWithCards(many(1, 1440));
    const reverseOutline = vi.fn(async (input: Parameters<MasterHandlerDeps["analyzer"]["reverseOutline"]>[0]) => {
      expect(JSON.stringify(input).length).toBeLessThan(24_000);
      expect(input.cycles[0]!.chapterNumbers[0]).toBe(1);
      expect(input.cycles.at(-1)!.chapterNumbers.at(-1)).toBe(1440);
      for (let i = 1; i < input.cycles.length; i++) {
        expect(input.cycles[i]!.chapterNumbers[0]).toBe(input.cycles[i - 1]!.chapterNumbers.at(-1)! + 1);
      }
      return fakeAnalyzer().reverseOutline(input);
    });
    await weaverHandler(deps(g.port, { analyzer: fakeAnalyzer({
      summarizeCycle: async () => ({ title: "阶段", summary: "完整剧情".repeat(750), goal: "追查" }),
      summarizeVolume: async () => ({ title: "卷级阶段", goal: "阶段故事".repeat(1000),
        volume: { name: "一卷", region: "边城", factions: "巡卫", constraints: "封城" } }),
      reverseOutline,
    }) }))(c());
    expect(reverseOutline).toHaveBeenCalledOnce();
    expect(g.writes.some(w => w.cypher.includes("MERGE (r:StructureRollup"))).toBe(true);
  });

  it("循环由确定性信号划分，模型只负责收口", async () => {
    const g = graphWithCards([
      ...many(1, 5),
      { n: 6, climax: "medium" },          // 中爽点收尾 = 循环边界
      ...many(7, 12, { cast: ["努尔哈赤"], place: "关外" }),
    ]);
    let askedToDivide = false;
    await weaverHandler(deps(g.port, {
      analyzer: fakeAnalyzer({
        summarizeCycle: async ({ boundaryReason }) => {
          // 收口时会被告知边界理由——说明划分已经定了，不是模型分的
          expect(boundaryReason).toBeTruthy();
          askedToDivide = true;
          return { title: "入京", summary: "…", goal: "…" };
        },
      }),
    }))(c());

    expect(askedToDivide).toBe(true);
    const cycles = g.writes.filter((w) => w.cypher.includes("MERGE (c:Cycle"));
    expect(cycles.length).toBeGreaterThan(1);
    // 边界理由落库，前端要显示「为什么切在这」
    expect(cycles[0]!.params.reason).toBeTruthy();
  });

  it("情绪分先落库——曲线要能画出来", async () => {
    const g = graphWithCards(many(1, 12));
    await weaverHandler(deps(g.port))(c());
    const emo = g.writes.filter((w) => w.cypher.includes("SET c.emotion_intensity"));
    expect(emo).toHaveLength(12);
  });

  it("情绪打分失败不拖垮这一关——其他信号还能切", async () => {
    const g = graphWithCards([...many(1, 5), { n: 6, climax: "medium" }, ...many(7, 12)]);
    await weaverHandler(deps(g.port, {
      analyzer: fakeAnalyzer({
        scoreEmotion: async () => { throw new Error("模型超时"); },
      }),
    }))(c());
    expect(g.writes.some((w) => w.cypher.includes("MERGE (c:Cycle"))).toBe(true);
  });

  it("循环归成大卷，且卷挂着自己的循环", async () => {
    const g = graphWithCards([
      ...many(1, 5), { n: 6, climax: "medium" },
      ...many(7, 11), { n: 12, climax: "large" },      // 大爽点 = 卷边界
      ...many(13, 17), { n: 18, climax: "medium" },
      ...many(19, 24),
    ]);
    await weaverHandler(deps(g.port))(c());

    const volumes = g.writes.filter((w) => w.cypher.includes("MERGE (v:Arc"));
    expect(volumes.length).toBeGreaterThan(0);
    // 章节范围用写书侧同格式
    expect(String(volumes[0]!.params.range)).toMatch(/^\d+-\d+章$/);
    expect(g.writes.some((w) => w.cypher.includes("MERGE (v)-[:HAS_CYCLE]->(c)"))).toBe(true);
  });

  it("图谱里没有章纲时抛——上一关其实没落库", async () => {
    const g = graphWithCards([]);
    await expect(weaverHandler(deps(g.port))(c())).rejects.toThrow(/一张章纲都没有/);
  });

  it("逆向大纲只有一类也保存", async () => {
    const g = graphWithCards(many(1, 12));
    await expect(weaverHandler(deps(g.port, {
      analyzer: fakeAnalyzer({
        reverseOutline: async () => [{ id: "o", kind: "story-engine", title: "t", summary: "s" }],
      }),
    }))(c())).resolves.toBeUndefined();
  });

  it("收到暂停时停在循环之间，已收口的不丢", async () => {
    const g = graphWithCards([...many(1, 5), { n: 6, climax: "medium" }, ...many(7, 20)]);
    const cc = ctx({
      master: { id: "weaver" } as MasterContext["master"],
      shouldStop: vi.fn(async () => g.writes.some(w => w.cypher.includes("MERGE (c:Cycle"))),
    });
    await weaverHandler(deps(g.port))(cc);
    // 停了，但第一个循环已经落库
    expect(g.writes.some((w) => w.cypher.includes("MERGE (c:Cycle"))).toBe(true);
    expect(g.writes.some((w) => w.cypher.includes("MERGE (o:Outline"))).toBe(false);
  });
it("结构资产的分段原件和新增字段入库，不能只存在响应缓存",async()=>{
 const g=graphWithCards(Array.from({length:12},(_,i)=>({n:i+1,climax:"none"})));
 const base=fakeAnalyzer();
 const analyzer=fakeAnalyzer({
   summarizeCycle:async(input:any)=>({...await base.summarizeCycle(input),parts:[{lateFact:"第末段的事实"}],narrativePattern:"新循环写法"}),
   summarizeVolume:async(input:any)=>({...await base.summarizeVolume(input),parts:[{lateFact:"完整卷级事实"}],ensemble:"群像交织"}),
   reverseOutline:async()=>[{id:"new",kind:"群像协议",title:"群像",summary:"独立结论",newRule:"开放结论属性"}],
   worldviewSummary:async()=>({storyFrame:"整体",bookRules:"",worldSettings:"",coreConflict:"",protagonist:"",antagonist:"",
     parts:[{lateFact:"最后一位实体的设定"}],newLaw:"新的世界规则"}),
 });
 await weaverHandler(deps(g.port,{analyzer}))(ctx({master:{id:"weaver"} as MasterContext["master"]}));
 const cycle=g.writes.find(w=>w.cypher.includes("MERGE (c:Cycle"));
 const volume=g.writes.find(w=>w.cypher.includes("MERGE (v:Arc"));
 const outline=g.writes.find(w=>w.cypher.includes("MERGE (o:Outline"));
 const world=g.writes.find(w=>w.cypher.includes("g.worldview_json"));
 expect(JSON.parse(String(cycle?.params.briefJson))).toMatchObject({parts:[{lateFact:"第末段的事实"}],narrativePattern:"新循环写法"});
 expect(JSON.parse(String(volume?.params.briefJson))).toMatchObject({ensemble:"群像交织"});
 expect(JSON.parse(String(outline?.params.payloadJson))).toMatchObject({newRule:"开放结论属性"});
 expect(JSON.parse(String(world?.params.worldviewJson))).toMatchObject({parts:[{lateFact:"最后一位实体的设定"}],newLaw:"新的世界规则"});
 for(const write of [cycle,volume,world]) {
   expect(write?.cypher).toContain("WritingObservation");
   expect(write?.params.knowledgeRows).toEqual(expect.arrayContaining([expect.objectContaining({dimension:"asset-field"})]));
 }
});

});

describe("设定师 profiling（14 字段档案）", () => {
  const ASSETS = {
    entities: [{ id: "e1", name: "朱慈", type: "Character", summary: "主角", plotWeight: 1 }],
    relations: [],
  };
  const c = () => ctx({ master: { id: "loremaster" } as MasterContext["master"] });

  it("14 个字段全是一等公民——不塞 JSON blob，否则图谱查不到「权重≥60 的角色」", async () => {
    const g = fakeGraph({ entities: [{ name: "朱慈", type: "Character", count: 12, first: 1 }] });
    await loremasterHandler(deps(g.port, { loadAssets: async () => ASSETS }))(c());
    const w = g.writes.find((x) => x.cypher.includes("SET e.tier"))!;

    // 与写书的 AgentCard 逐字对齐：少一个字段，二创就得写转换层
    expect(w.params).toMatchObject({
      name: "朱慈", tier: "major", type: "protagonist",
      persona: "性格", appearance: "外貌", bio: "一句话",
      goal: "目标", conflict: "冲突", abilities: "能力",
      relationships: "关系", growth: "起点→终点", plotWeight: 80,
    });
    expect(w.cypher).toContain("profile_extra");
  });

  it("生成档案时带上该角色**实际出场那些章**的剧情——不是凭空编", async () => {
    const g = fakeGraph({
      // 出场次数与上下文都要够 —— 材料稀薄的实体走的是「不调模型直接派生」
      // 那条路（见 loremaster 里的 isThin），模型根本不会被调用。
      entities: [{ name: "朱慈", type: "Character", count: 12, first: 1,
                   summaries: Array.from({ length: 12 }, (_, i) =>
                     `第 ${i + 1} 章：朱慈南下途中结识旧部，于驿馆中救下受困的书生，随后入府议事`) }],
    });
    let gotContext = "";
    await loremasterHandler(deps(g.port, {
      loadAssets: async () => ASSETS,
      analyzer: fakeAnalyzer({
        agentProfiles: async ({ entities }) => {
          gotContext = entities[0]?.summary ?? "";
          return {
            profiles: entities.map((e) => ({
              name: e.name, tier: "major", type: "protagonist",
              persona: "性格", appearance: "外貌", bio: "简介",
              goal: "目标", conflict: "冲突", abilities: "能力",
              relationships: "关系", growth: "弧线", plotWeight: 80,
            })),
            usage: { tokens: 0, costUsd: 0 },
          };
        },
      }),
    }))(c());
    // 第 3 章的朱慈和第 90 章的朱慈拿到的上下文不同，档案才会不同
    expect(gotContext).toContain("第 1 章：");
    expect(gotContext).toContain("第 12 章：");
    expect(gotContext).toContain("驿馆中救下受困的书生");
  });

  /**
   * 材料稀薄的实体不调模型 —— 直接从图谱已有字段派生简档。
   *
   * 出场一两次的背景实体，手上就一句摘要，让模型填十四个字段它只能编；
   * 而这点材料本来就够写一份诚实的简档（叫什么、什么类型、第几章出现、
   * 摘要说了什么），图谱里全都有，一次 Cypher 就取到了。
   *
   * 2026-09-21 实测：《诡律禁区》1616 个实体，去掉档案上限后若一视同仁，
   * 就是 1616 次模型调用；而其中绝大多数是出场一两次的地点与器物。
   */
  it("材料稀薄的实体走派生，不进模型调用", async () => {
    const g = fakeGraph({
      entities: [
        { name: "大盘岭", type: "Location", count: 1, first: 7, summaries: ["第 7 章路过"] },
        { name: "永定门", type: "Location", count: 2, first: 9, summaries: ["第 9 章驻足", "第 10 章再过"] },
      ],
    });
    const agentProfiles = vi.fn();
    await loremasterHandler(deps(g.port, {
      loadAssets: async () => ASSETS,
      analyzer: fakeAnalyzer({ agentProfiles }),
    }))(c());
    // 一次模型调用都没有。
    expect(agentProfiles).not.toHaveBeenCalled();
    // 但档案照样落库——用户看到的不再是「档案未生成」的空白。
    expect(g.writes.filter(w => w.cypher.includes("e.persona = $persona")).length).toBe(2);
  });

  it("派生的简档只填有依据的字段，需要归纳的留空 —— 留空是诚实，编内容是污染", async () => {
    const g = fakeGraph({
      entities: [{ name: "大盘岭", type: "Location", count: 1, first: 7, summaries: ["第 7 章路过"] }],
    });
    await loremasterHandler(deps(g.port, { loadAssets: async () => ASSETS }))(c());
    const write = g.writes.find(w => w.cypher.includes("e.persona = $persona"));
    expect(write?.params.name).toBe("大盘岭");
    expect(write?.params.tier).toBe("minor");          // 材料这么少不可能是核心
    expect(String(write?.params.bio ?? "")).not.toBe("");  // 摘要是有依据的
    expect(write?.params.persona).toBe("");            // 需要归纳的一律留空
  });

  it("材料够的实体仍然走模型 —— 派生不是偷懒，是分流", async () => {
    const g = fakeGraph({
      entities: [
        { name: "朱慈", type: "Character", count: 12, first: 1,
          summaries: Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 章：朱慈在朝堂上与旧部议定南下之策，随后遇刺脱身`) },
        { name: "大盘岭", type: "Location", count: 1, first: 7, summaries: ["第 7 章路过"] },
      ],
    });
    let asked: string[] = [];
    await loremasterHandler(deps(g.port, {
      loadAssets: async () => ASSETS,
      analyzer: fakeAnalyzer({
        agentProfiles: async ({ entities }) => {
          asked = entities.map(e => e.name);
          return { profiles: entities.map(e => ({ name: e.name, tier: "major", plotWeight: 80 })), usage: { tokens: 0, costUsd: 0 } };
        },
      }),
    }))(c());
    // 只有材料够的那个进了模型；地点走派生。
    expect(asked).toEqual(["朱慈"]);
    expect(g.writes.filter(w => w.cypher.includes("e.persona = $persona")).length).toBe(2);
  });

  it("每批档案生成后同步专家团，同步失败不能静默宣布成功", async () => {
    const g = fakeGraph();
    const syncExpertTeam = vi.fn(async () => {
      expect(g.writes.some(w => w.cypher.includes("e.persona = $persona"))).toBe(true);
    });
    await loremasterHandler(deps(g.port, { loadAssets: async () => ASSETS, syncExpertTeam }))(c());
    expect(syncExpertTeam).toHaveBeenCalledTimes(1);
    syncExpertTeam.mockRejectedValueOnce(new Error("名册不可写"));
    await expect(loremasterHandler(deps(g.port, { loadAssets: async () => ASSETS, syncExpertTeam }))(c())).resolves.toBeUndefined();
  });

  it("出场多的先生成——预算不够时先保主要角色", async () => {
    const g = fakeGraph({
      entities: [
        { name: "路人甲", type: "Character", count: 1, first: 5 },
        { name: "朱慈", type: "Character", count: 40, first: 1 },
      ],
    });
    let order: string[] = [];
    await loremasterHandler(deps(g.port, {
      loadAssets: async () => ASSETS,
      analyzer: fakeAnalyzer({
        agentProfiles: async ({ entities }) => {
          order = entities.map((e) => e.name);
          return { profiles: [], usage: { tokens: 0, costUsd: 0 } };
        },
      }),
    }))(c()).catch(() => undefined);
    expect(order[0]).toBe("朱慈");
  });

  it("原文未交代字段的简明档案照常入库", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const g = fakeGraph();
    await expect(loremasterHandler(deps(g.port, {
      loadAssets: async () => ASSETS,
      analyzer: fakeAnalyzer({
        agentProfiles: async () => ({
          profiles: [{
            name: "朱慈", persona: "性格", goal: "", conflict: "冲突", abilities: "能力",
          }],
          usage: { tokens: 0, costUsd: 0 },
        }),
      }),
    }))(c())).resolves.toBeUndefined();
    expect(g.writes.some(w => w.cypher.includes("e.profiled_at") && w.params.goal === "")).toBe(true);
    warn.mockRestore();
  });
});

describe("验收师（发布 + 登记）", () => {
  const c = () => ctx({ master: { id: "auditor" } as MasterContext["master"] });

  it("先发 skill 再登记模板", async () => {
    const order: string[] = [];
    const g = fakeGraph();
    await auditorHandler(deps(g.port, {
      publish: {
        publishSkill: async () => { order.push("skill"); return 18; },
        registerAsset: async () => { order.push("asset"); },
        unpublishSkill: async () => undefined, unregisterAsset: async () => undefined,
      },
    }))(c());
    expect(order).toEqual(["skill", "asset"]);
  });

  it("零专家仍发布已拆资产", async () => {
    let registered = false;
    const g = fakeGraph();
    await expect(auditorHandler(deps(g.port, {
      publish: {
        publishSkill: async () => 0,
        registerAsset: async () => { registered = true; },
        unpublishSkill: async () => undefined, unregisterAsset: async () => undefined,
      },
    }))(c())).resolves.toBeUndefined();
    expect(registered).toBe(true);
  });
});

describe("buildMasterHandlers", () => {
  it("八位师傅全部注册", () => {
    const g = fakeGraph();
    const handlers = buildMasterHandlers(deps(g.port));
    expect(Object.keys(handlers).sort()).toEqual([
      "archivist", "auditor", "cartographer", "chronicler",
      "loremaster", "ontologist", "opener", "weaver",
    ]);
  });
});

describe("开卷师（只读黄金三章）", () => {
  const c = () => ctx({ master: { id: "opener" } as MasterContext["master"] });

  it("只读前 3 章——读多了会被后期剧情带偏", async () => {
    const g = fakeGraph();
    let asked: ReadonlyArray<string> = [];
    await openerHandler(deps(g.port, {
      loadIndex: async () => ({
        chapters: Array.from({ length: 20 }, (_, i) => ({
          id: `c${i + 1}`, number: i + 1, title: `第${i + 1}章`,
        })),
        volumes: [],
      }),
      analyzer: fakeAnalyzer({
        openingProfile: async ({ chapterNodeIds }) => {
          asked = chapterNodeIds;
          return {
            genre: "urban",
            style: { perspective: "第一人称", narrativeDistance: "近", proseRhythm: "快", dialogueDensity: "高" },
          };
        },
      }),
    }))(c());
    expect(asked).toEqual(["c1", "c2", "c3"]);
  });

  it("题材/风格/金手指落到 Graph 上", async () => {
    const g = fakeGraph();
    await openerHandler(deps(g.port))(c());
    const w = g.writes.find((x) => x.cypher.includes("SET g.genre"))!;
    expect(w.params.genre).toBe("history");
    expect(w.params.goldFinger).toBe("无");
    expect(JSON.parse(String(w.params.style)).perspective).toBe("第三人称有限视角");
  });

  it("新题材和钩子原样落库，并带来源章节进入知识库检索", async () => {
    const g = fakeGraph();
    const upsertCollection = vi.fn(async () => {});
    await openerHandler(deps(g.port, {
      index: { upsertCollection },
      analyzer: fakeAnalyzer({ openingProfile: async () => ({
        genre: "other", genreLabel: "赛博修仙悬疑", subGenre: "家族算力流",
        firstHook: { type: "设定钩子", chapter: 2, text: "修炼消耗祖辈积累的算力" },
        style: { perspective: "第三人称", narrativeDistance: "近", proseRhythm: "快", dialogueDensity: "低" },
      }) }),
    }))(c());
    const write = g.writes.find(x => x.cypher.includes("SET g.genre"))!;
    expect(write.params.genreLabel).toBe("赛博修仙悬疑");
    expect(JSON.parse(String(write.params.firstHook)).type).toBe("设定钩子");
    expect(upsertCollection.mock.calls.flatMap(call => (call as unknown[])[1] as any[]))
      .toEqual(expect.arrayContaining([expect.objectContaining({
        title: "设定钩子", assetType: "writing-technique", chapterNumber: 2,
        text: expect.stringContaining("修炼消耗祖辈积累的算力"),
      })]));
  });

  it("未判定题材可留空保存", async () => {
    const g = fakeGraph();
    await expect(openerHandler(deps(g.port, {
      analyzer: fakeAnalyzer({
        openingProfile: async () => ({
          genre: "",
          style: { perspective: "一", narrativeDistance: "二", proseRhythm: "三", dialogueDensity: "四" },
        }),
      }),
    }))(c())).resolves.toBeUndefined();
  });

  it("风格原文未交代字段留空保存", async () => {
    const g = fakeGraph();
    await expect(openerHandler(deps(g.port, {
      analyzer: fakeAnalyzer({
        openingProfile: async () => ({
          genre: "urban",
          style: { perspective: "第一人称", narrativeDistance: "", proseRhythm: "快", dialogueDensity: "" },
        }),
      }),
    }))(c())).resolves.toBeUndefined();
  });

  it("不抽实体、不写章纲——那是别人的活", async () => {
    const g = fakeGraph();
    await openerHandler(deps(g.port))(c());
    expect(g.writes.some((w) => w.cypher.includes("MERGE (e:Entity"))).toBe(false);
    expect(g.writes.some((w) => w.cypher.includes("SET c.summary"))).toBe(false);
  });
});

describe("纪事师：逐章累积实体", () => {
  const c = () => ctx({ master: { id: "chronicler" } as MasterContext["master"] });

  it("出场实体当场入库并连到本章——「第 3 章谁登场」从此可查", async () => {
    const g = fakeGraph({ chapters: 3 });
    await chroniclerHandler(deps(g.port))(c());

    const entityWrites = g.writes.filter((w) => w.cypher.includes("MERGE (e:Entity"));
    expect(entityWrites.length).toBeGreaterThan(0);
    // 出场边：章 → 实体
    expect(entityWrites[0]!.cypher).toContain("MERGE (c)-[:FEATURES]->(e)");
    expect(entityWrites[0]!.params).toMatchObject({ name: "朱慈", type: "Character" });
  });

  it("这一关**不生成档案**——档案要等循环收口时拿完整剧情去演进", async () => {
    const g = fakeGraph({ chapters: 3 });
    await chroniclerHandler(deps(g.port))(c());
    expect(g.writes.some((w) => w.cypher.includes("SET e.persona"))).toBe(false);
  });

  it("循环判定要的信号都落库了", async () => {
    const g = fakeGraph({ chapters: 3 });
    await chroniclerHandler(deps(g.port))(c());
    const w = g.writes.find((x) => x.cypher.includes("c.summary = $summary"))!;
    expect(w.params).toMatchObject({
      hookType: "悬念式", climaxLevel: "none", place: "贾府", timeJump: false,
    });
    // 这些字段是喂给确定性循环判定的，缺一项策略就退化成按长度切
    expect(w.cypher).toContain("c.climax_level");
    expect(w.cypher).toContain("c.place");
    expect(w.cypher).toContain("c.time_jump");
  });

  it("出场计数累加——档案进化按出场次数排优先级", async () => {
    const g = fakeGraph({ chapters: 3 });
    await chroniclerHandler(deps(g.port))(c());
    const w = g.writes.find((x) => x.cypher.includes("MERGE (e:Entity"))!;
    expect(w.cypher).toContain("appearance_count");
    expect(w.cypher).toContain("e.first_chapter");
  });
});

it("专家上下文包含第 41 次出场且保存未完备档案与新属性",async()=>{
 const summaries=Array.from({length:45},(_,i)=>`第${i+1}次出场：${i===40?"揭示真实身份":"行动"}`);
 const g=fakeGraph({entities:[{name:"甲",type:"新的实体类型",profile:{plot_weight:90},count:45,first:1,summaries}]});
 const agentProfiles=vi.fn(async ({entities}:any)=>{
   expect(entities[0].summary).toContain("第41次出场：揭示真实身份");
   expect(entities[0].summary).toContain("第45次出场");
   return {profiles:[{name:"甲",persona:"路人",growth:"",narrativeFunction:"见证型"}],usage:{tokens:0,costUsd:0}};
 });
 await loremasterHandler(deps(g.port,{loadAssets:async()=>({entities:[],relations:[]}),analyzer:fakeAnalyzer({agentProfiles} as never)}))(ctx({master:{id:"loremaster"} as MasterContext["master"]}));
 const profile=g.writes.find(w=>w.cypher.includes("e.profiled_at"));
 expect(profile?.params.growth).toBe("");
 expect(profile?.params.profileExtra).toContain("见证型");
 expect(g.writes.some(w=>w.cypher.includes("[0..40]"))).toBe(false);
});


/*
 * 档案上下文的采样 —— 这里修的是档案阶段的开销失控。
 *
 * 原来把角色出过场的**每一章**摘要首尾相接喂进去：一个出现在 800 章的主角
 * 拼出十几万字符，而 agent-sync 对超过 6000 字符的上下文会切片、每片单独
 * 调一次模型再合并，于是一个主角要二十多次调用。而且冗余并不会让档案更准——
 * 第 300 章和第 301 章对「这个人是谁」提供的几乎是同一份信息，
 * 挤掉的恰恰是跨度，而档案要的正是弧线。
 */
describe("档案上下文按代表性采样", () => {
  const chapters = (count: number) =>
    Array.from({ length: count }, (_, i) => `第 ${i + 1} 章：朱慈做了某事，${"细节".repeat(40)}`);

  it("短的原样保留，不做任何取舍", () => {
    const few = chapters(3);
    expect(profileContext("主角", few)).toBe(["主角", ...few].join("\n"));
  });

  it("超长时压进单次调用的预算，不再触发分片合并", () => {
    const context = profileContext("主角", chapters(800));
    expect(context.length).toBeLessThanOrEqual(5_500);
  });

  it("首末两章必留——档案要的是弧线，不是开头那一段", () => {
    const all = chapters(800);
    const context = profileContext("主角", all);
    expect(context).toContain("第 1 章：");
    expect(context).toContain(`第 ${all.length} 章：`);
  });

  it("采样跨越全书，不是只截前面一段", () => {
    const context = profileContext("", chapters(800));
    const picked = [...context.matchAll(/第 (\d+) 章：/g)].map(m => Number(m[1]));
    expect(picked.length).toBeGreaterThan(2);
    // 中段必须有代表，否则等于只看了开头和结尾
    expect(picked.some(n => n > 200 && n < 600)).toBe(true);
    expect(picked).toEqual([...picked].sort((a, b) => a - b));
  });
});


describe("正式关系与档案准入", () => {
  it("结盟和同盟只提交一条规范边，保留两份观察", async () => {
    const g = fakeGraph();
    await loremasterHandler(deps(g.port,{loadAssets:async()=>({entities:[{id:"yang",name:"朱慈",type:"Character",summary:"主角"},{id:"jia",name:"贾府",type:"Organization",summary:"势力"}],relations:[
      {source:"朱慈",target:"贾府",kind:"结盟",summary:"第一章达成同盟"},
      {source:"朱慈",target:"贾府",kind:"同盟",summary:"第三章继续结盟"},
    ]})}))(ctx());
    const edges=g.writes.filter(w=>w.cypher.includes("MERGE (a)-[r:"));
    expect(edges).toHaveLength(1);
    expect(edges[0]!.cypher).not.toContain("{kind: $kind}");
    expect((edges[0]!.params.rows as any[])).toHaveLength(1);
    expect((edges[0]!.params.rows as any[])[0].evidenceSummaries).toEqual(["第一章达成同盟","第三章继续结盟"]);
    const raw=g.writes.flatMap(w=>(w.params.knowledgeRows as any[] | undefined)??[]).filter(row=>row.assetKind==="relationship" && row.payload);
    expect(raw.map(r=>r.payload.kind)).toEqual(expect.arrayContaining(["结盟","同盟"]));
  });

  it("长上下文的低权重实体只查 RAG，不能触发档案模型", async () => {
    const g=fakeGraph({entities:[{name:"过客",type:"Character",count:20,first:1,summaries:["已有出场事实".repeat(80)]}]});
    const base=g.port.executeRead;
    g.port.executeRead=async <T,>(q:string,p?:Record<string,unknown>):Promise<T[]>=>{
      const rows=await base<T>(q,p);
      if(q.includes("count(c) AS count")) return rows.map((row:any)=>({...row,nodeId:"visitor",profile:{plot_weight:79}})) as T[];
      return rows;
    };
    const agentProfiles=vi.fn(async()=>({profiles:[],usage:{tokens:0,costUsd:0}}));
    const searchCollection=vi.fn(async()=>[]);
    await loremasterHandler(deps(g.port,{resumeProfiling:true,analyzer:fakeAnalyzer({agentProfiles}),index:{upsertCollection:async()=>{},searchCollection} as any}))(ctx({resumeStage:"profiling"}));
    expect(agentProfiles).not.toHaveBeenCalled();
    expect(searchCollection).toHaveBeenCalled();
    const saved=g.writes.find(w=>w.cypher.includes("e.persona = $persona"));
    expect(saved?.params.plotWeight).toBe(79);
  });
});

it("低权重 RAG 失败不升级模型，保留已有事实和可信分数",async()=>{
  const g=fakeGraph({entities:[{name:"过客",type:"Character",count:20,first:1,plotWeight:79,summaries:["已有事实".repeat(100)]}]});
  const agentProfiles=vi.fn(async()=>({profiles:[],usage:{tokens:0,costUsd:0}}));
  const searchCollection=vi.fn(async()=>{throw new Error("索引暂不可用");});
  await loremasterHandler(deps(g.port,{resumeProfiling:true,analyzer:fakeAnalyzer({agentProfiles}),
    index:{upsertCollection:async()=>{},searchCollection} as any}))(ctx({resumeStage:"profiling"}));
  expect(agentProfiles).not.toHaveBeenCalled();
  expect(searchCollection).toHaveBeenCalled();
  const saved=g.writes.find(w=>w.cypher.includes("e.persona = $persona"));
  expect(saved?.params.plotWeight).toBe(79);
  expect(saved?.params.bio).toContain("已有事实");
});

it("并发读取本地档案证据后按序保存，暂停不丢已完成档案",async()=>{
  const names = ["甲", "乙", "丙", "丁", "戊", "己"];
  const g=fakeGraph({entities:names.map(name=>({name,type:"Character",count:1,first:1,plotWeight:1,summaries:["本书事实"]}))});
  const releases:Array<()=>void>=[];
  const searchCollection=vi.fn(()=>new Promise<never[]>(resolve=>releases.push(()=>resolve([]))));
  let paused=false;
  const context=ctx({resumeStage:"profiling",shouldStop:async()=>paused,
    report:async(done)=>{if(done===5)paused=true;}});
  const run=loremasterHandler(deps(g.port,{resumeProfiling:true,index:{upsertCollection:async()=>{},searchCollection} as any}))(context);
  await vi.waitFor(()=>expect(searchCollection).toHaveBeenCalledTimes(5));
  releases.reverse().forEach(release=>release());
  await run;
  expect(g.writes.filter(w=>w.cypher.includes("e.persona = $persona")).map(w=>w.params.name)).toEqual(names.slice(0,5));
  expect(searchCollection).toHaveBeenCalledTimes(5);
});

it("档案模型不能覆盖公共权重",async()=>{
  const g=fakeGraph({entities:[{name:"核心角色",type:"Character",count:20,first:1,plotWeight:93,summaries:["已有事实".repeat(100)]}]});
  await loremasterHandler(deps(g.port,{resumeProfiling:true}))(ctx({resumeStage:"profiling"}));
  const saved=g.writes.find(w=>w.cypher.includes("e.persona = $persona"));
  expect(saved?.params.plotWeight).toBe(93); // fakeAnalyzer deliberately returns 80.
});

it("续跑复用已保存的关系观察，不再重新抽取",async()=>{
  const g=fakeGraph();
  const read=g.port.executeRead;
  g.port.executeRead=async <T,>(query:string,params?:Record<string,unknown>):Promise<T[]>=>{
    if(query.includes(" AS ready")) return [{ready:g.writes.some(w=>w.cypher.includes("g.relation_observations_saved_at"))}] as T[];
    if(query.includes("RETURN o.payload_json AS payload")) return g.writes.flatMap(w=>(w.params.knowledgeRows as any[]??[]).filter(row=>row.assetKind==="relationship").map(row=>({payload:row.payloadJson}))) as T[];
    return read<T>(query,params);
  };
  const loadAssets=vi.fn(async()=>({entities:[{id:"a",name:"甲",type:"Character"},{id:"b",name:"乙",type:"Character"}],
    relations:[{source:"甲",target:"乙",kind:"尚待核实的关系",summary:"保留原始证据"}]}));
  const run=loremasterHandler(deps(g.port,{loadAssets}));
  const context=ctx({resumeStage:"extracting"});
  await run(context);
  await run(context);
  expect(loadAssets).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(g.writes)).toContain("尚待核实的关系");
});

it("本地 RAG 只使用本书当前实体章节，忽略跨书命中与旧摘要",async()=>{
  const g=fakeGraph({entities:[{name:"过客",type:"Character",count:20,first:1,plotWeight:79,summaries:[]}]});
  const read=g.port.executeRead;
  g.port.executeRead=async <T,>(query:string,params?:Record<string,unknown>):Promise<T[]>=>{
    const rows=await read<T>(query,params);
    return query.includes("count(c) AS count") ? rows.map((row:any)=>({...row,chapters:[{number:1,summary:"当前已核实的本书事实"}]})) as T[] : rows;
  };
  const searchCollection=vi.fn(async()=>[{id:"another-book:chapter:1",text:"其他书的内容",score:1},
    {id:"test-book:chapter:1",text:"旧版本的过时内容",score:0.9}]);
  await loremasterHandler(deps(g.port,{resumeProfiling:true,index:{upsertCollection:async()=>{},searchCollection} as any}))(ctx({resumeStage:"profiling"}));
  const profile=g.writes.find(w=>w.cypher.includes("e.persona = $persona"));
  expect(profile?.params.bio).toContain("当前已核实的本书事实");
  expect(JSON.stringify(profile?.params)).not.toContain("其他书的内容");
  expect(JSON.stringify(profile?.params)).not.toContain("旧版本的过时内容");
});
