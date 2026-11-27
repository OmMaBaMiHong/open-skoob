import { NOVEL_RELATION_TYPES } from "@skoob/core";
/**
 * 拆书全链路集成测试 —— 编排器 + 七位师傅真正串起来跑完一本书。
 *
 * 前面两个测试文件分别测编排（顺序/门禁/失败策略）和单个师傅（写了什么 Cypher）。
 * 这一个测的是它们**合在一起到底能不能跑通**——这正是老流程栽的地方：
 * 每一步单看都成功，合起来产出是空的。
 *
 * 关键设计：假图谱**真的维护状态**，`collectFacts` 从图谱里数，而不是硬编码
 * 一份「刚好全过」的事实。这样测的才是真实的因果链：
 *
 *   师傅写图谱 → 事实从图谱数出来 → 门禁按事实判 → 通过才往下走
 *
 * 如果哪位师傅其实没写进去，事实就数不到，门禁就会拦——和线上一模一样。
 */
import { describe, it, expect } from "vitest";
import { runDeconstruction, type DeconstructionStatePort, type DeconstructionEvent } from "@skoob/core";
import { buildMasterHandlers, type GraphWritePort, type MasterHandlerDeps } from "./deconstruction-masters.js";
import type { DeconstructionFacts } from "@skoob/core";

/** 一个真的存东西的内存图谱——够用来支撑门禁的计数查询。 */
function memoryGraph() {
  const state = {
    graph: 0, entityTypes: new Set<string>(), relationTypes: new Set<string>(),
    volumes: new Set<string>(), arcs: new Set<string>(), chapters: new Map<number, { summary?: string; climax?: string }>(),
    cycles: new Set<string>(), covered: new Set<number>(),
    outlineKinds: new Set<string>(),
    foreshadowNodes: 3,
    genre: "", style: "", openingStored:false,outlineStored:false,extractionStored:false,
    entities: new Map<number | string, { profiled: boolean; weight: number }>(),
    edges: 0,
  };
  const port: GraphWritePort = {
    executeWrite: async (cypher, params = {}) => {
      const p = params as Record<string, never>;
      if(cypher.includes("g.opening_at = datetime()")) state.openingStored=true;
      if(cypher.includes("g.outlining_at=datetime()")) state.outlineStored=true;
      if(cypher.includes("g.extracted_at=datetime()")) state.extractionStored=true;
      if (cypher.includes("SET g.genre")) { state.genre = String(p.genre); state.style = String(p.style); }
      else if (cypher.includes("MERGE (g:Graph")) state.graph = 1;
      else if (cypher.includes("MERGE (t:EntityType")) state.entityTypes.add(String(p.name));
      else if (cypher.includes("MERGE (t:RelationType")) state.relationTypes.add(String(p.name));
      // 两种「卷」要分开记：Volume 是本体师按索引建的物理卷（门禁数它），
      // Arc 是脉络师从循环推导的大地图。混在一起会让卷门禁数出错的数。
      else if (cypher.includes("MERGE (v:Volume")) state.volumes.add(String(p.name));
      else if (cypher.includes("MERGE (v:Arc")) state.arcs.add(String(p.id));
      else if (cypher.includes("MERGE (c:Chapter") && !state.chapters.has(Number(p.number))) state.chapters.set(Number(p.number), {});
      else if (cypher.includes("SET c.summary")) {
        // climax 必须一起存：它是循环判定的主信号，丢了就只能按长度切。
        // 参数名对齐章卡字段登记表（chapterCardPersistence）的键：climaxLevel。
        state.chapters.set(Number(p.number), {
          summary: String(p.summary), climax: String(p.climaxLevel ?? "none"),
        });
      } else if (cypher.includes("MERGE (c:Cycle")) state.cycles.add(String(p.id));
      else if (cypher.includes("COVERS")) {
        // 新脉络师按区间连边（start..end），不再传章号数组。
        for (let n = Number(p.start); n <= Number(p.end); n += 1) state.covered.add(n);
      } else if (cypher.includes("MERGE (o:Outline")) state.outlineKinds.add(String(p.kind));
      else if (cypher.includes("MERGE (e:Entity")) {
        state.entities.set(String(p.name), { profiled: false, weight: Number(p.weight) });
      } else if (cypher.includes("SET e.tier")) {
        const cur = state.entities.get(String(p.name));
        if (cur) state.entities.set(String(p.name), { ...cur, profiled: true });
      } else if (cypher.includes("MERGE (a)-[")) state.edges += Array.isArray(p.rows) ? p.rows.length : 0;  // 按类别分批写，累加
      else if (cypher.includes("DELETE old")) state.edges = 0;
      return null;
    },
    executeRead: async <T,>(cypher: string): Promise<T[]> => {
      if (cypher.includes("count(g) AS n")) return [{ n: state.graph }] as unknown as T[];
      /* 纪事师开工前先问「哪些章已经出过章纲」——续跑与重试靠它跳过已完成的章。
         这一条要排在计数分支之前：它同时含 HAS_CHAPTER 与 summary 判空，
         顺序反了会被当成计数查询，返回一个数字而不是章号列表。 */
      if (cypher.includes("RETURN c.number AS number") && !cypher.includes("title")) {
        return [...state.chapters.entries()]
          .filter(([, v]) => v.summary)
          .map(([n]) => ({ number: n })) as unknown as T[];
      }
      if (cypher.includes("RETURN c.chapter_id")) {
        return [...state.chapters.entries()]
          .filter(([, v]) => v.summary)
          .map(([n, v]) => ({
            // 回读键名对齐登记表（chapterCardReadColumns 的 AS 别名）。
            chapterNodeId: `c${n}`, chapterNumber: n, summary: v.summary,
            climaxLevel: v.climax ?? "none", place: "贾府", timeJump: false,
            cast: ["朱慈"], foreshadow_planted: [], foreshadow_paidOff: [],
          }))
          .sort((a, b) => a.chapterNumber - b.chapterNumber) as unknown as T[];
      }
      if (cypher.includes("RETURN e.name AS name, elementId(e) AS nodeId") && !cypher.includes("properties(e)"))
        return [...state.entities.keys()].map(name=>({name,nodeId:name})) as T[];
      // 设定师回读实体连同出场轨迹
      if (cypher.includes("RETURN e.name AS name") && cypher.includes("count(c) AS count")) {
        return [...state.entities.keys()].map((name) => ({
          name, type: "Character", count: 3, first: 1,
          summaries: ["第 1 章", "第 2 章", "第 3 章"],
        })) as unknown as T[];
      }
      /* 纪事师收尾对账：范围内每章有没有章纲 / 标记。这个替身只记摘要（没有标记写入分支），
         有摘要 = 已处理，其余按无标记返回——与真图谱一致。要排在下面的 summary 计数分支之前，
         否则会被当成计数查询，收尾会把全部章当悬空章重拆一遍。 */
      if (cypher.includes("AS hasSummary")) {
        return [...state.chapters.entries()].map(([n, v]) => ({
          chapterNumber: n, hasSummary: Boolean(v.summary), unavailable: false, kind: null, reason: "",
        })) as unknown as T[];
      }
      if (cypher.includes("c.summary IS NOT NULL")) {
        return [{ n: [...state.chapters.values()].filter((c) => c.summary).length }] as unknown as T[];
      }
      if (cypher.includes("HAS_CHAPTER")) return [{ n: state.chapters.size }] as unknown as T[];
      return [{ n: 0 }] as unknown as T[];
    },
  };
  return { port, state };
}

const CHAPTERS = Array.from({ length: 12 }, (_, i) => ({
  id: `ch-${i + 1}`, number: i + 1, title: `第 ${i + 1} 章`, volume: i < 6 ? "上卷" : "下卷",
}));
const ENTITIES = [
  { id: "e1", name: "朱慈", type: "Character", summary: "主角", plotWeight: 1 },
  { id: "e2", name: "林黛玉", type: "Character", summary: "女主", plotWeight: 1 },
  { id: "e3", name: "贾府", type: "Organization", summary: "势力", plotWeight: 0 },
  { id: "e4", name: "京师", type: "Location", summary: "地点", plotWeight: 0 },
];
const OUTLINE_KINDS = ["story-engine", "protagonist-contract", "power-ladder", "major-thread", "ending-state"];

function makeDeps(graph: GraphWritePort, over: Partial<MasterHandlerDeps> = {}): MasterHandlerDeps {
  return {
    graph, graphId: "honglou", projectRoot: "/tmp",
    loadIndex: async () => ({ chapters: CHAPTERS, volumes: ["上卷", "下卷"] }),
    loadAssets: async () => ({
      entities: ENTITIES,
      // 主角至少 3 条出边——门禁 protagonist-connected 要求主角有关系网，
      // 只连一两个人的「主角」在图谱上立不住。
      relations: [
        { source: "朱慈", target: "林黛玉", kind: "LOVES", summary: "" },
        { source: "朱慈", target: "贾府", kind: "SUBORDINATE_TO", summary: "" },
        { source: "朱慈", target: "京师", kind: "LOCATED_IN", summary: "" },
      ],
    }),
    analyzer: {
      chapterCards: async ({ chapterNodeIds }) => chapterNodeIds.map((id) => {
        const n = Number(id.replace("ch-", ""));
        return {
          chapterNodeId: id, chapterNumber: n, summary: `第 ${n} 章发生了事`,
          events: ["事件"], hooks: ["钩子"], rhythmPosition: "setup",
          appearances: [{ name: "朱慈", type: "Character", firstAppearance: n === 1 }],
          hookType: "悬念式",
          climaxLevel: (n === 6 ? "medium" : "none") as "none" | "medium",
          place: "贾府", timeJump: false,
          foreshadow: { planted: [], paidOff: [] },
        };
      }),
      scoreEmotion: async ({ chapters }) => chapters.map((c) => ({
        number: c.number,
        // 第 6 章造一个高峰 + 断崖，让确定性策略有信号可切
        intensity: c.number === 6 ? 9 : 4,
        valence: 0,
      })),
      summarizeCycle: async () => ({ title: "循环", summary: "…", goal: "…" }),
      summarizeVolume: async () => ({
        title: "卷", goal: "…",
        volume: { name: "贾府", region: "京师", factions: "内阁", constraints: "无" },
      }),
      reverseOutline: async () => OUTLINE_KINDS.map((kind, i) => ({
        id: `o-${i}`, kind, title: kind, summary: "…",
      })),
      agentProfiles: async ({ entities }) => ({
        profiles: entities.map((e) => ({
          name: e.name, tier: "major", type: "protagonist",
          persona: "性格", appearance: "外貌", bio: "简介",
          goal: "目标", conflict: "冲突", abilities: "能力",
          relationships: "关系", growth: "弧线", plotWeight: 80, flowTags: [],
        })),
        usage: { tokens: 0, costUsd: 0 },
      }),
      openingProfile: async () => ({
        genre: "history", goldFinger: "无",
        style: {
          perspective: "第三人称有限视角", narrativeDistance: "中等",
          proseRhythm: "张弛有度", dialogueDensity: "偏多",
        },
      }),
    },
    publish: {
      publishSkill: async () => 4, registerAsset: async () => undefined,
      unpublishSkill: async () => undefined, unregisterAsset: async () => undefined,
    },
    sourceRevision: "rev1",
    readChapters: async () => CHAPTERS.map((c) => ({
      path: `chapters/${c.number}.md`, content: `第 ${c.number} 章正文`,
    })),
    uploadSource: async () => ({ ok: true }),
    chapterBatchSize: 5,
    ...over,
  };
}

/** 事实全部从内存图谱数出来——不硬编码「刚好全过」。 */
function factsFrom(state: ReturnType<typeof memoryGraph>["state"], skillLocated = true): DeconstructionFacts {
  const chapters = [...state.chapters.values()];
  const profiled = [...state.entities.values()].filter((e) => e.profiled).length;
  return {
    slug: "honglou",
    openingStored:state.openingStored,outlineStored:state.outlineStored,extractionStored:state.extractionStored,
    manifestPresent: true,
    storedChapters: CHAPTERS.length,
    indexChapters: CHAPTERS.length,
    indexVolumes: 2,
    volumesDeclared: true,
    graphNodes: state.graph,
    genreDecided: state.genre !== "",
    styleProfiled: state.style !== "" && state.style !== "{}",
    entityTypes: state.entityTypes.size,
    relationTypes: state.relationTypes.size,
    chapterNodes: state.chapters.size,
    chapterNodesWithSummary: chapters.filter((c) => c.summary).length,
    // 逐章要素覆盖率：假图谱里凡有摘要的章都算抽到了实体与钩子
    chaptersWithCast: chapters.filter((c) => c.summary).length,
    chaptersWithHook: chapters.filter((c) => c.summary).length,
    volumeNodes: state.volumes.size,
    cycleNodes: state.cycles.size,
    chaptersCoveredByCycle: state.covered.size,
    outlineKinds: state.outlineKinds.size,
    foreshadowNodes: 3,
    extractedEntities: ENTITIES.length,
    entityNodes: state.entities.size,
    // 假图谱不做别名归并，对账时归并数按 0 计。
    mergedAliases: 0,
    entityRelationEdges: state.edges,
    protagonistOutDegree: state.edges,
    expectedProfiles: ENTITIES.length,
    completeProfiles: profiled,
    protagonistProfileComplete: profiled > 0,
    assetRegistered: true,
    assetHasGraphId: true,
    assetHasBlobKey: true,
    skillLocated,
  };
}

function statePort() {
  const stages: string[] = [];
  let failed: string | null = null;
  let completed = false;
  let partial: { slug: string; scopeChapters: number; bookChapters: number; agentCount: number } | null = null;
  const port: DeconstructionStatePort = {
    advanceStage: async ({ stage }) => { stages.push(stage); },
    reportStageProgress: async () => undefined,
    reportUsage: async () => undefined,
    failDeconstruction: async ({ reason }) => { failed = reason; },
    completeDeconstruction: async () => { completed = true; },
    pausePartialDeconstruction: async (input) => { partial = input; },
  };
  return {
    port, stages,
    get failed() { return failed; },
    get completed() { return completed; },
    get partial() { return partial; },
  };
}

describe("拆书全链路", () => {
  it("八师串起来能跑完一本书，图谱里真有东西", async () => {
    const g = memoryGraph();
    const st = statePort();
    const events: DeconstructionEvent[] = [];

    const result = await runDeconstruction({
      slug: "honglou", title: "红楼抄家后", graphId: "honglou",
      sourceBlobKey: "honglou/rev1/",
      handlers: buildMasterHandlers(makeDeps(g.port)),
      state: st.port,
      collectFacts: async () => factsFrom(g.state),
      onEvent: (e) => events.push(e),
    });

    expect(st.failed).toBeNull();
    expect(result.ok).toBe(true);
    expect(result.stage).toBe("ready");
    expect(st.completed).toBe(true);

    // 图谱里真的有东西——这正是老流程做不到的
    expect(g.state.graph).toBe(1);
    expect(g.state.entityTypes.size).toBe(7);
    expect(g.state.relationTypes.size).toBe(NOVEL_RELATION_TYPES.length);
    expect(g.state.volumes.size).toBe(2);      // 本体师按索引建的物理卷
    expect(g.state.arcs.size).toBeGreaterThan(0);  // 脉络师从循环推导的大地图
    expect(g.state.chapters.size).toBe(12);
    expect([...g.state.chapters.values()].every((c) => c.summary)).toBe(true);
    expect(g.state.cycles.size).toBe(2);
    expect(g.state.covered.size).toBe(12);
    expect(g.state.outlineKinds.size).toBe(5);
    expect(g.state.entities.size).toBe(4);
    expect(g.state.edges).toBe(3);
    expect([...g.state.entities.values()].every((e) => e.profiled)).toBe(true);
  });

  it("部分拆解（只拆前 N 章）：六师跑完停成已暂停，不验收、不发布、不转 ready", async () => {
    const g = memoryGraph();
    const st = statePort();
    const events: DeconstructionEvent[] = [];

    const result = await runDeconstruction({
      slug: "honglou", title: "红楼抄家后", graphId: "honglou",
      sourceBlobKey: "honglou/rev1/",
      handlers: buildMasterHandlers(makeDeps(g.port)),
      state: st.port,
      collectFacts: async () => factsFrom(g.state),
      onEvent: (e) => events.push(e),
      // 只拆前 3 章（全书 12 章）：部分范围
      scope: { scopeChapters: 3, bookChapters: 12 },
    });

    // 停成「已暂停」，不是 ready，也不是失败
    expect(result.ok).toBe(true);
    expect(result.stopped).toBe(true);
    expect(result.partial).toBe(true);
    expect(result.stage).toBe("profiling");
    expect(st.completed).toBe(false);
    expect(st.failed).toBeNull();
    // 验收师没有进场：auditing 阶段从未出现
    expect(st.stages).not.toContain("auditing");
    // 范围如实入账：前 3/12 章
    expect(st.partial).toEqual({ slug: "honglou", scopeChapters: 3, bookChapters: 12, agentCount: 4 });

    // 全本（scope = book）不受分支影响，照走验收转 ready
    const g2 = memoryGraph();
    const st2 = statePort();
    const full = await runDeconstruction({
      slug: "honglou", title: "红楼抄家后", graphId: "honglou", sourceBlobKey: "k",
      handlers: buildMasterHandlers(makeDeps(g2.port)),
      state: st2.port,
      collectFacts: async () => factsFrom(g2.state),
      scope: { scopeChapters: 12, bookChapters: 12 },
    });
    expect(full.ok).toBe(true);
    expect(full.partial).toBeUndefined();
    expect(full.stage).toBe("ready");
    expect(st2.completed).toBe(true);
    expect(st2.partial).toBeNull();
  });

  it("阶段按八师顺序推进，图谱在内容工作之前就建好", async () => {
    const g = memoryGraph();
    const st = statePort();
    await runDeconstruction({
      slug: "honglou", title: "红楼抄家后", graphId: "honglou", sourceBlobKey: "k",
      handlers: buildMasterHandlers(makeDeps(g.port)),
      state: st.port,
      collectFacts: async () => factsFrom(g.state),
    });

    expect(st.stages).toEqual([
      "stored", "indexed", "opening", "graph_ready", "chaptering",
      "outlining", "extracting", "profiling", "auditing",
    ]);
    // graph_ready 必须早于 chaptering/outlining/extracting
    expect(st.stages.indexOf("graph_ready")).toBeLessThan(st.stages.indexOf("chaptering"));
  });

  it("章纲没落库时，脉络师之前就被拦下——不会一路跑到最后才发现", async () => {
    const g = memoryGraph();
    const st = statePort();
    const result = await runDeconstruction({
      slug: "honglou", title: "红楼抄家后", graphId: "honglou", sourceBlobKey: "k",
      handlers: buildMasterHandlers(makeDeps(g.port, {
        // 纪事师拿不到章卡 → 什么都没落库
        analyzer: { ...makeDeps(g.port).analyzer, chapterCards: async () => [] },
      })),
      state: st.port,
      collectFacts: async () => factsFrom(g.state),
    });

    expect(result.ok).toBe(false);
    expect(result.failedMaster).toBe("chronicler");
    // 关键：脉络师和设定师的活一点都没干
    expect(g.state.cycles.size).toBe(0);
    expect(g.state.entities.size).toBe(0);
  });

  it("复刻线上那次事故：全部步骤都跑了，但实体没落库 → 必须失败", async () => {
    const g = memoryGraph();
    const st = statePort();
    // 设定师照跑，但图谱写入被吞掉（模拟「写库静默失败」）
    const swallowing: GraphWritePort = {
      executeWrite: async (cypher, params) => {
        if (cypher.includes("MERGE (e:Entity")) return null;   // 吞掉实体写入
        return g.port.executeWrite(cypher, params);
      },
      executeRead: g.port.executeRead,
    };
    const result = await runDeconstruction({
      slug: "honglou", title: "红楼抄家后", graphId: "honglou", sourceBlobKey: "k",
      handlers: buildMasterHandlers(makeDeps(swallowing)),
      state: st.port,
      collectFacts: async () => factsFrom(g.state),
    });

    expect(result.ok).toBe(false);
    expect(result.failedMaster).toBe("loremaster");
    expect(result.reason).toMatch(/实体已抽出并落图谱|智能体档案达标率/);
    expect(st.completed).toBe(false);
  });

  it("零专家不阻挡已保存资产完成与发布", async () => {
    const g = memoryGraph();
    const st = statePort();
    const result = await runDeconstruction({
      slug: "honglou", title: "红楼抄家后", graphId: "honglou", sourceBlobKey: "k",
      handlers: buildMasterHandlers(makeDeps(g.port, {
        publish: {
          publishSkill: async () => 0, registerAsset: async () => undefined,
          unpublishSkill: async () => undefined, unregisterAsset: async () => undefined,
        },
      })),
      state: st.port,
      collectFacts: async () => factsFrom(g.state),
    });

    expect(result.ok).toBe(true);
    expect(result.stage).toBe("ready");
    expect(st.completed).toBe(true);
  });

  it("母本没能进对象存储时，第一关就停——后面六位一个都不该跑", async () => {
    const g = memoryGraph();
    const st = statePort();
    const result = await runDeconstruction({
      slug: "honglou", title: "红楼抄家后", graphId: "honglou", sourceBlobKey: "k",
      handlers: buildMasterHandlers(makeDeps(g.port, {
        uploadSource: async () => null,   // 对象存储没配
      })),
      state: st.port,
      // 事实如实反映：manifest 不在
      collectFacts: async () => ({ ...factsFrom(g.state), manifestPresent: false, storedChapters: 0 }),
    });

    expect(result.ok).toBe(false);
    expect(result.failedMaster).toBe("archivist");
    // 图谱一个字都没写——本体师根本没轮到
    expect(g.state.graph).toBe(0);
    expect(g.state.chapters.size).toBe(0);
  });
});

it("keeps the full skeleton, analyzes a trial, then only the additional chapters", async () => {
  const g = memoryGraph(), st = statePort(), deps = makeDeps(g.port);
  const calls: string[][] = [];
  const chapterCards = deps.analyzer.chapterCards;
  const run = (count: number) => runDeconstruction({ slug: "honglou", title: "红楼抄家后", graphId: "honglou", sourceBlobKey: "honglou/rev1/",
    handlers: buildMasterHandlers({ ...deps,
      loadAnalysisIndex: async () => ({ chapters: CHAPTERS.slice(0, count), volumes: ["上卷", "下卷"] }),
      analyzer: { ...deps.analyzer, chapterCards: async input => { calls.push([...input.chapterNodeIds]); return chapterCards(input); } },
    }), state: st.port, scope: { scopeChapters: count, bookChapters: 12 },
    collectFacts: async () => ({ ...factsFrom(g.state), analysisChapters: count }),
  });
  expect((await run(3)).partial).toBe(true);
  expect(g.state.chapters.size).toBe(12);
  expect([...g.state.chapters.values()].filter(chapter => chapter.summary)).toHaveLength(3);
  const first = g.state.chapters.get(1)?.summary;
  calls.length = 0;
  expect((await run(6)).partial).toBe(true);
  expect(calls.flat()).toEqual(CHAPTERS.slice(3, 6).map(chapter => chapter.id));
  expect(g.state.chapters.get(1)?.summary).toBe(first);
  expect([...g.state.chapters.values()].filter(chapter => chapter.summary)).toHaveLength(6);
  expect(st.completed).toBe(false);
});

it("全链路保留新大纲类别且允许简明档案、空风格字段",async()=>{
 const g=memoryGraph(),st=statePort(),base=makeDeps(g.port);
 const result=await runDeconstruction({slug:"honglou",title:"开放写法",graphId:"honglou",sourceBlobKey:"k",
 handlers:buildMasterHandlers({...base,analyzer:{...base.analyzer,
 openingProfile:async()=>({genre:"新型场景叙事",style:{perspective:"",narrativeDistance:"",proseRhythm:"",dialogueDensity:""}}),
 reverseOutline:async()=>[{id:"new",kind:"多视角交织",title:"交织",summary:"未完结的群像"}],
 agentProfiles:async({entities})=>({profiles:entities.map(e=>({name:e.name,persona:"一句简介",growth:""} as any)),usage:{tokens:0,costUsd:0}}),
 }}),state:st.port,collectFacts:async()=>factsFrom(g.state)});
 expect(result.ok).toBe(true);expect(st.completed).toBe(true);
 expect([...g.state.outlineKinds]).toEqual(["多视角交织"]);
 expect(g.state.genre).toBe("新型场景叙事");
 expect([...g.state.entities.values()].every(e=>e.profiled)).toBe(true);
});
