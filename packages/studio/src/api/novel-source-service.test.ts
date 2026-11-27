/**
 * 写书流水线的母本素材：skill → 书记录上的目录 → 图谱 / 检索，按进度现查。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildSourceLocator, createUnifiedBookSkill, type BookTemplateData } from "@skoob/core";
import type { AuditGraphPort } from "./deconstruction-audit.js";

const REVISION = "d".repeat(64);
const putFile = vi.hoisted(() => vi.fn(async (_bookId: string, _path: string, _content: string) => undefined));
vi.mock("@skoob/core", async (original) => ({
  ...await original<typeof import("@skoob/core")>(),
  getBookPersistence: () => ({ putFile }),
}));
const store = vi.hoisted(() => ({ skill: "", locator: null as unknown, malformedOutline: false, legacyGoldenThree: false, private: false, price: 0, granted: false, objects: new Map<string, string>(), skills: new Map<string, string>(), locators: new Map<string, unknown>() }));
vi.mock("@skoob/core/db", async (original) => ({
  ...await original<typeof import("@skoob/core/db")>(),
  queryStrict: async (sql: string, params: unknown[] = []) => {
    if (sql.includes("FROM book WHERE") || sql.includes("FROM book_catalog")) return [];
    if (sql.includes("FROM asset")) return [{ id: "1", slug: String(params[0]), graph_id: String(params[0]), creator_user_id: "owner", visibility: store.private ? "private" : "public", review_status: "pending", origin: "deconstructed", lifecycle: "ready", unlock_price_yuan: String(store.price) }];
    return [];
  },
  hasReuseGrant: async () => store.granted,
  readCapabilityFile: async (id: string) => store.skills.get(id) ?? store.skill,
  readNovelLocator: async (_kind: string, id: string) => store.locators.get(id) ?? store.locator,
  readLocatedObject: async (key: string) => store.objects.get(key) ?? null,
}));

const { configureNovelSources, renderSourceReference, readNovelSourceCreationContexts, renderNovelSourceCreationContexts,readSemanticChapterCards } = await import("./novel-source-service.js");

it("adds an opt-in partial chapter-card batch while preserving the original strict and allowMissing behavior",async()=>{
 const executeRead=vi.fn(async()=>[{number:{toNumber:()=>1},title:"一",summary:"已有摘要",events:["已有事件"],hooks:[]}]);
 const partialGraph={executeRead} as unknown as AuditGraphPort;
 await expect(readSemanticChapterCards(partialGraph,"graph",[1,2])).rejects.toThrow("缺少");
 expect((await readSemanticChapterCards(partialGraph,"graph",[1,2],{allowMissing:true})).size).toBe(0);
 executeRead.mockClear();const cards=await readSemanticChapterCards(partialGraph,"graph",[1,2],{allowPartial:true});
 expect([...cards.keys()]).toEqual([1]);expect(executeRead).toHaveBeenCalledOnce();
});

const cypherLog: string[] = [];
/** 母本 1000 章，循环每 100 章一段。 */
const graph: AuditGraphPort = {
  async executeRead<T>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
    cypherLog.push(cypher);
    if (cypher.includes("AS genre") && cypher.includes("AS genreLabel")) return [{
      genre: "fantasy", genreLabel: "仙侠", style: JSON.stringify({ perspective: "第三人称", narrativeDistance: "贴近主角", proseRhythm: "短句推进", dialoguePattern: "少量对话", suspensePattern: "信息差悬念" }),
      firstHook: JSON.stringify({ type: "债务危机", chapter: 1, text: "这句原文不能进入创作上下文" }), era: "修真时代", powerSystem: "境界修行", seed: "宗门林立", worldviewJson: "{}",
      storyFrame: "围绕债务与宗门生存展开的仙侠故事", bookRules: "境界不可越阶", worldSettings: "修真宗门社会", coreConflict: "生存与债务冲突",
    }] as T[];
    if (cypher.includes("AS subGenre")) return [{ subGenre: "宗门修仙", protagonistDebut: "主角先以行动亮相", goldFinger: "以债务契约为代价的修行机会" }] as T[];
    if (cypher.includes("HAS_OUTLINE") && cypher.includes("payload_json")) {
      if (store.malformedOutline) return [{ id: "broken-outline", kind: "ending-state", title: "结局态", summary: "结局总结", payloadJson: "{" }] as T[];
      return Array.from({ length: 7 }, (_, i) => ({
        id: `outline-${i + 1}`, kind: `kind-${i + 1}`, title: `逆向结论${i + 1}`,
        summary: i === 5 ? "完整逆向大纲末尾结论：结局状态必须保留到底" : i === 6 ? "" : `逆向大纲摘要${i + 1}`,
        payloadJson: JSON.stringify({ id: `outline-${i + 1}`, type: `kind-${i + 1}`, title: `逆向结论${i + 1}`, summary: `payload摘要${i + 1}`, evidenceRefs: [{ nodeId: `chapter-${i + 1}` }], storyMechanism: { trigger: "债务压迫", escalation: ["门规逼迫", "外敌追杀"], payoff: "主角以代价换取生机" }, originalText: "原始摘录不应预载" }),
      })) as T[];
    }
    if (cypher.includes("HAS_GOLDEN_THREE") && cypher.includes("t.report")) return [{
      ...(store.legacyGoldenThree ? { report: JSON.stringify({
        chapter1: {
          hookText: "旧开篇原句不能进入写作提示", hookPosition: 155,
          protagonistImpression: "主角先靠行动显出精于算计", protagonistAppearAt: 220,
          personaContrast: "外冷内急", immersionDesign: "从欠债危机切入",
          infoLoad: "moderate", goldFingerShown: "false", endHookType: "危机", endHook: "债主堵住山门",
        },
        chapter2: { personaEstablished: "主动承担代价", goalStated: "先偿债再入门", newObstacle: "门规要求押注", endHook: "契约被撕毁" },
        chapter3: { goldFingerOrMainline: "契约引出修行主线", advantageShown: "主角识破条款漏洞", mainlineHook: "债契牵出宗门旧案" },
      }) } : {
      report: JSON.stringify({
        openingApproach: "冷开场直接进入债务冲突，先立人物再补世界规则",
        openingLine: "这句开篇原文不应进入创作上下文",
        observations: [
          { dimension: "首个钩子", finding: "债务危机直接打断日常", evidence: "这句观察引用原文不应进入创作上下文", chapter: 1, position: 860 },
          { dimension: "主角登场", finding: "动作立人", evidence: "开篇技法原文依据", chapter: 1, position: 12 },
        ],
        goldenLines: [
          { text: "这句金句原文不应进入创作上下文", role: "宣言", chapter: 1 },
          { text: "开篇金句完整保留", role: "宣言", chapter: 1 },
        ],
        cautions: ["不要只复刻债务冲突，要替换冲突来源"],
        platformFit: "",
      }) }),
      goldFingerActual: "以债务契约为代价的修行机会",
    }] as T[];
    if (cypher.includes("c.number IN $numbers") && cypher.includes("coalesce(c.hooks")) {
      if ((params.numbers as number[]).includes(999)) return [] as T[];
      return (params.numbers as number[]).map((number) => ({
        number, title: `第${number}章`, summary: `${"完整章卡摘要".repeat(80)}摘要尾部不能截断`,
        hooks: ["章末钩子主体", "钩子字段末尾保留"], hookType: "危机悬念",
        events: ["事件主体", "事件字段末尾保留"], planted: ["本章埋下伏笔"], paid: ["本章回收伏笔"],
        rhythm: "先压后扬", purpose: "推进人物处境", stateChanges: ["从被动转为主动"], nextBridge: "债主追至山门",
        intensity: 8, climax: "medium", place: "外门广场",
      })) as T[];
    }
    if (cypher.includes("HAS_WRITING_OBSERVATION") && cypher.includes("o.chapter IN $numbers")) {
      return (params.numbers as number[]).map((chapter) => ({ chapter, dimension: "hook", label: "冲突先行", evidence: "金句技法证据完整保留", position: 860 })) as T[];
    }
    if (cypher.includes("max(c.number)")) return [{ n: 1000 }] as T[];
    if (cypher.includes("HAS_CYCLE") && cypher.includes("$to")) {
      const from = Number(params.from), to = Number(params.to);
      return Array.from({ length: 10 }, (_, i) => ({
        title: `循环${i + 1}`, summary: `循环${i + 1}摘要完整保留`, goal: i === 2 ? `${"循环3完整目标".repeat(40)}循环目标尾部保留` : `目标${i + 1}`,
        coreConflict: `核心冲突${i + 1}`, startState: `起始状态${i + 1}`, escalations: i === 2 ? `${"完整压力".repeat(50)}压力尾部保留` : "升级过程",
        midpointReversal: "中点反转", climax: "高潮", settlement: "结算", endState: `结束状态${i + 1}`, nextHook: `下一段钩子${i + 1}`,
        pressure: "旧兼容压力", reversal: "旧兼容反转", payoff: "旧兼容收益", start: i * 100 + 1, end: (i + 1) * 100,
      }))
        .filter((c) => c.end >= from && c.start <= to) as T[];
    }
    if (cypher.includes("HAS_CHAPTER]->(c:Chapter) WHERE c.number IN")) {
      return (params.numbers as number[]).map((n) => ({ number: n, title: `第${n}章`, summary: `母本第${n}章：主角被逼签下契约` })) as T[];
    }
    return [];
  },
};

const index = {
  schemaVersion: 2, bookId: "mogate", title: "魔门", builtAt: "2026-09-25T00:00:00.000Z", sourceRevision: REVISION,
  chapters: [
    { id: "chapter-1", kind: "chapter", title: "第1章", summary: "", chapterNumber: 1, page: 1, sourcePath: "chapters/0001.md", startOffset: 0, endOffset: 5, contentSha256: "e".repeat(64) },
    { id: "chapter-2", kind: "chapter", title: "第2章", summary: "", chapterNumber: 2, page: 2, sourcePath: "chapters/0002.md", startOffset: 0, endOffset: 5, contentSha256: "e".repeat(64) },
    { id: "chapter-3", kind: "chapter", title: "第3章", summary: "", chapterNumber: 3, page: 3, sourcePath: "chapters/0003.md", startOffset: 0, endOffset: 5, contentSha256: "e".repeat(64) },
    { id: "chapter-201", kind: "chapter", title: "第201章", summary: "", chapterNumber: 201, page: 201, sourcePath: "chapters/0201.md", startOffset: 0, endOffset: 5, contentSha256: "e".repeat(64) },
  ],
};

beforeAll(() => {
  const skill = createUnifiedBookSkill({
    origin: "deconstructed", graphId: "mogate", title: "魔门", author: "作者", license: "licensed", genre: "仙侠",
    synopsis: "", style: { perspective: "", narrativeDistance: "", proseRhythm: "", dialoguePattern: "", suspensePattern: "" },
    worldview: { era: "", setting: "", socialOrder: "", powerSystem: "", coreConflict: "", hardRules: [] },
    volumes: [], cycles: [], agents: [], settings: [], index,
  } as unknown as BookTemplateData, { kind: "source", id: "mogate" });
  store.skill = JSON.stringify(skill);
  store.locator = buildSourceLocator({ sourceId: "mogate", indexRevision: REVISION, graphId: "mogate", skill: skill.id });
  store.skills.set(skill.id, store.skill);
  store.locators.set("mogate", store.locator);
  store.objects.set("tianwang/sources/mogate/analysis-book/story/index/tianwang-index.v2.json", JSON.stringify(index));
  configureNovelSources({
    searchRag: async (_key, query) => query.includes("开篇测试")
      ? [{ id: "c1", score: 0.9, title: "第1章", text: "章节卡", chapterNumber: 1 }]
      : query.includes("legacy-opening-2")
        ? [{ id: "c2", score: 0.9, title: "第2章", text: "章节卡", chapterNumber: 2 }]
        : query.includes("legacy-opening-3")
          ? [{ id: "c3", score: 0.9, title: "第3章", text: "章节卡", chapterNumber: 3 }]
      : [{ id: "c201", score: 0.8, title: "第201章", text: "章节卡", chapterNumber: 201 }],
    getGraph: async () => graph,
  });
});

afterAll(() => configureNovelSources({}));

const skillId = () => (JSON.parse(store.skill) as { id: string }).id;

describe("写书流水线的母本素材", () => {
  it("母本书级事实读取为空时失败，不拿来源标题冒充世界依据", async () => {
    const read = vi.spyOn(graph, "executeRead").mockResolvedValueOnce([]);
    try {
      await expect(renderSourceReference({ bookId: "b", templateIds: [skillId(), "remold-policy"], stage: "chapter", query: "q", chapterStart: 1, chapterEnd: 1, targetChapters: 500 }))
        .rejects.toThrow("书级事实读取为空");
    } finally { read.mockRestore(); }
  });
  it("没选母本的书返回空串，不查任何东西", async () => {
    cypherLog.length = 0;
    await expect(renderSourceReference({ bookId: "b", templateIds: ["remold-policy"], stage: "chapter", query: "q", chapterStart: 1, chapterEnd: 1, targetChapters: 500 }))
      .resolves.toBe("");
    expect(cypherLog).toEqual([]);
  });

  it("卷：二创方式 + 作者方向 + 母本同进度的循环 + 相关章节卡", async () => {
    const direction = "作者方向必须完整保留".repeat(100);
    const text = await renderSourceReference({
      bookId: "b", templateIds: [skillId(), "remold-policy"], stage: "volume", query: "第二卷：入仙门",
      // 本书 500 章里的 101–150 章 ↔ 母本 1000 章里的 201–300 章
      chapterStart: 101, chapterEnd: 150, targetChapters: 500, direction,
    });
    expect(text).toContain("魔改");
    expect(text).toContain("修真宗门社会");
    expect(text).toContain("力量体系：境界修行");
    expect(text).toContain("硬规则：境界不可越阶");
    expect(text).toContain("短句推进");
    expect(text).toContain(direction);
    expect(text).toContain("【循环3】母本第201–300章");
    expect(text).toContain("循环目标尾部保留");
    expect(text).toContain("压力尾部保留");
    expect(text).toContain("循环3摘要完整保留");
    expect(text).toContain("核心冲突3");
    expect(text).toContain("起始状态3");
    expect(text).toContain("结束状态3");
    expect(text).toContain("下一段钩子3");
    expect(text).not.toContain("【循环2】");
    expect(text).not.toContain("【循环4】");
    expect(text).toContain("【母本 mogate · 第201章 第201章】");
    expect(text).toContain("完整章卡摘要".repeat(80) + "摘要尾部不能截断");
    expect(text).toContain("钩子字段末尾保留");
    expect(text).toContain("事件字段末尾保留");
    expect(text).toContain("本章埋下伏笔");
    // 全部查询都从 Graph 锚定出发。
    expect(cypherLog.every((cypher) => cypher.includes(":Graph") && cypher.includes("graph_id") && cypher.includes("$graphId"))).toBe(true);
  });

  it("卷范围覆盖到的循环全部保留，作者方向不截短", async () => {
    const text = await renderSourceReference({
      bookId: "b", templateIds: [skillId()], stage: "volume", query: "全书跨度",
      chapterStart: 1, chapterEnd: 500, targetChapters: 500, direction: "方向尾部".repeat(250),
    });
    expect(text).toContain("【循环10】母本第901–1000章");
    expect(text).toContain("方向尾部".repeat(250));
  });

  it("章阶段只保留写法技法分析，金句和证据摘录按需核查", async () => {
    const text = await renderSourceReference({
      bookId: "b", templateIds: [skillId()], stage: "chapter", query: "第1章 入门",
      chapterStart: 1, chapterEnd: 1, targetChapters: 500, direction: "方向".repeat(400),
    });
    expect(text).toContain("【循环1】母本第1–100章");
    expect(text).toContain("跨阶段技法参考");
    expect(text).toContain("后期事件不得直接当成本章已发生的事实");
    expect(text).toContain("母本是本书的世界观、修炼体系、战斗规则与风格基准");
    expect(text).toContain("修真宗门社会");
    expect(text).toContain("硬规则：境界不可越阶");
    expect(text).toContain("方向".repeat(400));
    expect(text).not.toContain("金句技法证据完整保留");
    expect(text).not.toContain("开篇金句完整保留");
    expect(text).not.toContain("开篇技法原文依据");
  });

  it("章阶段只读语义命中章卡的完整摘要与技法分类，不预载金句原文", async () => {
    const text = await renderSourceReference({
      bookId: "b", templateIds: [skillId()], stage: "chapter", query: "开篇测试",
      chapterStart: 1, chapterEnd: 1, targetChapters: 500,
    });

    expect(text).toContain("摘要尾部不能截断");
    expect(text).toContain("写法技法：hook · 冲突先行");
    expect(text).not.toContain("金句技法证据完整保留");
    expect(text).not.toContain("开篇金句完整保留");
    expect(text).not.toContain("开篇技法原文依据");
    expect(text).toContain("本章回收伏笔");
    expect(cypherLog.some((cypher) => cypher.includes("o.chapter IN $numbers"))).toBe(true);
  });

  it("连续两章查同一母本时复用候选实体缓存，不再每章全扫图谱", async () => {
    cypherLog.length = 0;
    await renderSourceReference({
      bookId: "b", templateIds: [skillId()], stage: "chapter", query: "第2章 推进",
      chapterStart: 2, chapterEnd: 2, targetChapters: 500,
    });
    const firstEntityScans = cypherLog.filter((cypher) => cypher.includes("HAS_ENTITY") && cypher.includes("AS aliases")).length;
    cypherLog.length = 0;
    await renderSourceReference({
      bookId: "b", templateIds: [skillId()], stage: "chapter", query: "第3章 推进",
      chapterStart: 3, chapterEnd: 3, targetChapters: 500,
    });
    const secondEntityScans = cypherLog.filter((cypher) => cypher.includes("HAS_ENTITY") && cypher.includes("AS aliases")).length;
    expect(firstEntityScans).toBeLessThanOrEqual(1);
    expect(secondEntityScans).toBe(0);
  });
});

describe("意图卡与创作启动的母本核心资料", () => {
  it("完整保留书级画像与逆向大纲末尾；开篇写法不再进二创上下文（2026-10-01 去掉黄金三章）", async () => {
    cypherLog.length = 0;
    const contexts = await readNovelSourceCreationContexts([skillId()]);
    const text = renderNovelSourceCreationContexts(contexts);

    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({ sourceKind: "source", sourceId: "mogate", skillId: skillId(), graphId: "mogate" });
    expect(text).toContain("仙侠");
    expect(text).toContain("修真宗门社会");
    expect(text).toContain("完整逆向大纲末尾结论：结局状态必须保留到底");
    expect(text).toContain("[kind-7] 逆向结论7（outline-7）");
    expect(text).toContain('storyMechanism: {"trigger":"债务压迫","escalation":["门规逼迫","外敌追杀"],"payoff":"主角以代价换取生机"}');
    expect(text).not.toContain("冷开场直接进入债务冲突，先立人物再补世界规则");
    expect(text).not.toContain("债务危机直接打断日常");
    expect(text).toContain("全书钩子");
    expect(text).toContain("全书事件流");
    expect(text).not.toContain("这句开篇原文");
    expect(text).not.toContain("这句观察引用原文");
    expect(text).not.toContain("这句金句原文");
    expect(text).not.toContain("原始摘录不应预载");
    expect(cypherLog.every((cypher) => cypher.includes(":Graph") && cypher.includes("graph_id") && cypher.includes("$graphId"))).toBe(true);
    expect(cypherLog.some((cypher) => cypher.includes("HAS_ENTITY") || cypher.includes("HAS_CHAPTER") || cypher.includes(":Chapter"))).toBe(false);
  });

  it("按每个真实母本 skill/locator 读取并保留各自来源 ID", async () => {
    const revision = "f".repeat(64);
    const secondIndex = { ...index, bookId: "second-source", sourceRevision: revision };
    const second = createUnifiedBookSkill({
      origin: "deconstructed", graphId: "second-graph", title: "第二本母本", author: "作者", license: "licensed", genre: "仙侠",
      synopsis: "第二本的故事", style: { perspective: "", narrativeDistance: "", proseRhythm: "", dialoguePattern: "", suspensePattern: "" },
      worldview: { era: "", setting: "", socialOrder: "", powerSystem: "", coreConflict: "", hardRules: [] },
      volumes: [], cycles: [], agents: [], settings: [], index: secondIndex,
    } as unknown as BookTemplateData, { kind: "source", id: "second-source" });
    store.skills.set(second.id, JSON.stringify(second));
    store.locators.set("second-source", buildSourceLocator({ sourceId: "second-source", indexRevision: revision, graphId: "second-graph", skill: second.id }));
    store.objects.set("tianwang/sources/second-source/analysis-book/story/index/tianwang-index.v2.json", JSON.stringify(secondIndex));

    const contexts = await readNovelSourceCreationContexts([skillId(), second.id]);

    expect(contexts.map((context) => [context.skillId, context.sourceId, context.graphId])).toEqual([
      [skillId(), "mogate", "mogate"],
      [second.id, "second-source", "second-graph"],
    ]);

    putFile.mockClear();
    await renderSourceReference({ bookId: "draft", templateIds: [skillId(), second.id], stage: "chapter",
      query: "母本章节", chapterStart: 7, chapterEnd: 7, targetChapters: 500 });
    expect(putFile).toHaveBeenCalledOnce();
    const [bookId, path, json] = putFile.mock.calls[0]!;
    expect([bookId, path]).toEqual(["draft", "story/runtime/chapter-0007.source-refs.json"]);
    expect(JSON.parse(json)).toMatchObject({
      version: "source-refs-v1", chapter: 7, mother: { skillId: second.id }, chapters: [201],
      sources: [
        { mother: { skillId: skillId() }, chapters: [201] },
        { mother: { skillId: second.id }, chapters: [201] },
      ],
    });
  });

  it("逆向大纲 payload_json 损坏时显式失败，不伪装成空大纲", async () => {
    store.malformedOutline = true;
    try {
      await expect(readNovelSourceCreationContexts([skillId()])).rejects.toThrow(/payload_json 格式损坏/u);
    } finally {
      store.malformedOutline = false;
    }
  });

  it("旧版 chapter1/2/3 开篇分析也不进书级上下文（每章同一个金句开场标准，不单设黄金三章）", async () => {
    store.legacyGoldenThree = true;
    try {
      const contexts = await readNovelSourceCreationContexts([skillId()]);
      const text = renderNovelSourceCreationContexts(contexts);
      expect(text).not.toContain("主角先靠行动显出精于算计");
      expect(text).not.toContain("主动承担代价");
      expect(text).not.toContain("契约引出修行主线");
      expect(text).not.toContain("旧开篇原句不能进入写作提示");
      expect(text).not.toContain("goldFingerShown");
    } finally {
      store.legacyGoldenThree = false;
    }
  });

  it.each([
    [1, "开篇测试", "主角先靠行动显出精于算计"],
    [2, "legacy-opening-2", "主动承担代价"],
    [3, "legacy-opening-3", "契约引出修行主线"],
  ])("阶段章卡第%s章不再附开篇技法与原句", async (_chapter, query, expected) => {
    store.legacyGoldenThree = true;
    try {
      const chapter = Number(_chapter);
      const text = await renderSourceReference({
        bookId: "b", templateIds: [skillId()], stage: "chapter", query,
        chapterStart: chapter, chapterEnd: chapter, targetChapters: 500,
      });
      expect(text).not.toContain(expected);
      expect(text).not.toContain("开篇技法");
      expect(text).not.toContain("旧开篇原句不能进入写作提示");
    } finally {
      store.legacyGoldenThree = false;
    }
  });
});

describe("装配顺序", () => {
  it("先拿走查询端、后装配依赖，照样按新依赖查（天王运行时比 HTTP 服务先建）", async () => {
    const { novelSkillService } = await import("./novel-source-service.js");
    const early = novelSkillService();
    configureNovelSources({});
    await expect(early.queryIndex({ skillId: skillId(), query: "q", limit: 1 })).rejects.toThrow(/未配置/u);
    configureNovelSources({
      searchRag: async () => [{ id: "c201", score: 0.8, title: "第201章", text: "章节卡", chapterNumber: 201 }],
      getGraph: async () => graph,
    });
    const found = await early.queryIndex({ skillId: skillId(), query: "q", limit: 1 });
    expect(found.results.map((r) => r.nodeId)).toEqual(["chapter-201"]);
    expect(novelSkillService()).toBe(early);
  });
});

describe("按名字查母本（容错）", () => {
  const lookupGraph: AuditGraphPort = {
    async executeRead<T>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
      if (cypher.includes("HAS_ENTITY") && cypher.includes("AS aliases")) return [{ id: "e1", name: "吕阳", kind: "角色", aliases: [], weight: 100 }] as T[];
      if (cypher.includes("HAS_CYCLE") && cypher.includes("c.title AS name")) return [{ id: "c-6-10", name: "魔门立足" }] as T[];
      if (cypher.includes("HAS_OUTLINE") && cypher.includes("AS name")) return [] as T[];
      if (cypher.includes("coalesce(c.cycle_id, c.id) = $id")) return params.id === "c-6-10" ? [{ c: { title: "魔门立足", goal: "活下去" } }] as T[] : [];
      return [];
    },
  };

  it("描述性的说法用语义检索给候选（不自动认定）；名字不像也给候选", async () => {
    const semanticKeys: string[] = [];
    configureNovelSources({
      getGraph: async () => lookupGraph,
      searchRag: async (key, query) => {
        semanticKeys.push(key);
        return query.includes("站稳脚跟") && key.endsWith(":structure") ? [{ id: "s1", score: 0.9, title: "魔门立足", text: "", chapterNumber: null }] : [];
      },
    });
    const { novelSkillService } = await import("./novel-source-service.js");
    const svc = novelSkillService();
    await expect(svc.readAsset({ skillId: skillId(), assetId: "主角在魔门站稳脚跟那一段" })).resolves.toMatchObject({
      found: false, suggestions: [{ name: "魔门立足", kind: "循环" }],
    });
    // 候选名再查一次就拿到真实数据。
    await expect(svc.readAsset({ skillId: skillId(), assetId: "魔门立足" })).resolves.toMatchObject({
      found: true, asset: { kind: "循环", record: { goal: "活下去" } },
    });
    expect(semanticKeys).toEqual(expect.arrayContaining(["book:mogate:agents", "book:mogate:structure"]));
    const miss = await svc.readAsset({ skillId: skillId(), assetId: "吕洋洋洋" });
    expect(miss).toMatchObject({ found: false, suggestions: [{ name: "吕阳" }] });
  });

  it("read_novel_asset(chapter-N) 精确读取一张完整章卡，其他名字不扩大为全章扫描", async () => {
    cypherLog.length = 0;
    configureNovelSources({ getGraph: async () => graph });
    const { novelSkillService } = await import("./novel-source-service.js");
    const service = novelSkillService();

    const found = await service.readAsset({ skillId: skillId(), assetId: "chapter-201" });
    expect(found).toMatchObject({
      found: true,
      asset: {
        kind: "章节卡",
        record: {
          chapterNumber: 201,
          hooks: ["章末钩子主体", "钩子字段末尾保留"],
          events: ["事件主体", "事件字段末尾保留"],
          foreshadowPlanted: ["本章埋下伏笔"],
          foreshadowPaid: ["本章回收伏笔"],
          writingTechniques: [{ dimension: "hook", label: "冲突先行", evidence: "金句技法证据完整保留" }],
        },
      },
    });
    expect(cypherLog.some((cypher) => cypher.includes("c.number IN $numbers"))).toBe(true);
    expect(cypherLog.some((cypher) => cypher.includes("HAS_CHAPTER") && !cypher.includes("c.number IN $numbers"))).toBe(false);

    const openingCard = await service.readAsset({ skillId: skillId(), assetId: "chapter-1" });
    expect(openingCard).toMatchObject({
      found: true,
      asset: { record: { goldenLines: expect.arrayContaining([{ role: "宣言", text: "开篇金句完整保留", chapter: 1 }]) } },
    });

    cypherLog.length = 0;
    await expect(service.readAsset({ skillId: skillId(), assetId: "chapter-999" })).resolves.toMatchObject({
      found: false,
      message: expect.stringContaining("没找到叫「chapter-999」"),
    });
    expect(cypherLog.some((cypher) => cypher.includes("c.number IN $numbers"))).toBe(true);

    cypherLog.length = 0;
    await service.readAsset({ skillId: skillId(), assetId: "chapter-201x" });
    expect(cypherLog.some((cypher) => cypher.includes("HAS_CHAPTER"))).toBe(false);
  });
});

it("all mother Skill reads stop before querying content when private or unpaid", async () => {
  const { novelSkillService } = await import("./novel-source-service.js");
  const svc = novelSkillService();
  const checks = [() => svc.queryIndex({ skillId: skillId(), query: "q", limit: 1 }), () => svc.readAsset({ skillId: skillId(), assetId: "chapter-1" }), () => readNovelSourceCreationContexts([skillId()])];
  try {
    for (const [privateValue, price, code] of [[true, 0, "RESOURCE_NOT_FOUND"], [false, 2, "UNLOCK_REQUIRED"]] as const) {
      store.private = privateValue; store.price = price; cypherLog.length = 0;
      for (const check of checks) await expect(check()).rejects.toMatchObject({ code });
      expect(cypherLog).toEqual([]);
    }
  } finally { store.private = false; store.price = 0; }
});

it("reads existing deconstruction facts without requiring original chapter files", async () => {
  const key = "tianwang/sources/mogate/analysis-book/story/index/tianwang-index.v2.json";
  const saved = store.objects.get(key)!;
  store.objects.delete(key);
  try {
    const { novelSkillService } = await import("./novel-source-service.js");
    const service = novelSkillService();
    expect((await readNovelSourceCreationContexts([skillId()]))[0]).toMatchObject({ graphId: "mogate", sourceId: "mogate" });
    expect((await service.readAsset({ skillId: skillId(), assetId: "chapter-201" })).found).toBe(true);
    await expect(service.readEvidence({ skillId: skillId(), nodeId: "chapter-201" })).rejects.toThrow("章节索引不在对象存储");
  } finally { store.objects.set(key, saved); }
});
