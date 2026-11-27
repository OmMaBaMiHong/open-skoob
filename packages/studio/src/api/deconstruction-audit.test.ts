import { NOVEL_RELATION_TYPES } from "@skoob/core";
/**
 * 验收师：判据必须来自**回读**，不采信步骤自述。
 *
 * 回归 2026-08-29。那次 1440 章的拆书里每一步都"成功"了——返回值合 schema、
 * 353 步全部 confirmed、workflow.succeeded——产出却是空的。
 * 唯一能识破它的办法就是回头去数：图谱里到底有几个节点、几条边。
 *
 * 所以这里用一个**按 Cypher 返回计数**的假图谱，直接构造那次运行的真实状态，
 * 要求验收不通过；再构造一个完整落地的状态，要求通过。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { DECONSTRUCTION_GATES, runMasterGates, runDeconstruction, auditDeconstruction } from "@skoob/core";
import { collectDeconstructionFacts, auditDeconstructionRun } from "./deconstruction-audit.js";

const hasSource = vi.hoisted(() => vi.fn());
const readSourceManifest = vi.hoisted(() => vi.fn());
const query = vi.hoisted(() => vi.fn());
const queryStrict = vi.hoisted(() => vi.fn());
vi.mock("@skoob/core/db", () => ({ hasSource, readSourceManifest, query, queryStrict, readCapabilityFile, readNovelLocator }));

/*
 * 天王模板本体在库里（asset_content 的 novel-skill.json），索引目录在书的记录上——
 * 验收师核「skill 能不能按链接找到这本书」是查库，所以这里 mock 读库那两支。
 */
const readCapabilityFile = vi.hoisted(() => vi.fn());
const readNovelLocator = vi.hoisted(() => vi.fn());
const REVISION = "a".repeat(64);
const THIN_SKILL = JSON.stringify({
  id: "novel-source-test", name: "测试 Skill", description: "入口", whenToUse: "二创", source: "project",
  triggers: [], sessionKinds: [], promptPacks: [], toolHints: [], contextNeeds: [], body: "按需查询。",
  kind: "novel-source", version: 3, sourceBookId: "test-book", locator: { kind: "source", id: "test-book" },
  graphId: "test-book", license: "licensed", genre: "", sourceRevision: REVISION, indexRevision: REVISION,
  capabilities: ["query-index"], queryScope: { maxEvidenceCharactersPerCall: 4000, maxResultsPerCall: 8 },
});
const LOCATOR = { version: 1, kind: "source", id: "test-book", indexRevision: REVISION, graphId: "test-book", rag: { chapters: "book:test-book:chapters" },
  chapterIndex: "tianwang/sources/test-book/analysis-book/story/index/tianwang-index.v2.json",
  chapterRoot: "tianwang/sources/test-book/analysis-book/", skill: "novel-source-test" };

/**
 * 假图谱：按 Cypher 里的关键字返回计数。
 * 不用真 Neo4j 是因为要测的是**判定逻辑**，不是 Cypher 语法。
 */
function fakeGraph(counts: Record<string, number>) {
  return {
    executeRead: vi.fn(async (cypher: string) => {
      if(cypher.includes("AS openingStored")) return [{openingStored:!!counts["count(g) AS n"],outlineStored:!!counts["count(g) AS n"],extractionStored:!!counts["count(g) AS n"]}];
      for (const [needle, n] of Object.entries(counts)) {
        if (cypher.includes(needle)) return [{ n }];
      }
      return [{ n: 0 }];
    }),
  };
}

/** 一本全部落地正确的书（40 章、8 位专家）。 */
const LANDED = {
  "count(g) AS n": 1,
  "EntityType": 7,
  "RelationType": NOVEL_RELATION_TYPES.length,
  "c.summary IS NOT NULL": 40,
  "HAS_CHAPTER]->(c:Chapter) RETURN": 40,
  // 逐章要素覆盖率——纪事师新增的两道门禁数它们
  "(c)-[:FEATURES]->(:Entity)": 40,
  "size(c.hooks) > 0": 40,
  "Volume": 2,
  "HAS_CYCLE": 5,
  "COVERS": 40,
  "HAS_OUTLINE": 5,
  // 归并计数走的是 merged 别名，和实体计数分开——同一个 needle 会串。
  "merged.aliases": 0,
  "HAS_ENTITY]->(e:Entity) RETURN": 8,
  "-[r]->(b:Entity": 9,
  "MATCH (a)-[r]->(:Entity": 4,
  "e.profiled_at IS NOT NULL": 8,
  // 主角档案完整性：排序加了并列破平的字段，needle 跟着改。
  "ORDER BY coalesce(e.plot_weight, 0) DESC": 1,
};

const BASE = {
  root: "/tmp/root", slug: "test-book", graphId: "test-book",
  sourceRevision: "rev1", skillId: "novel-source-test",
  indexChapters: 40, indexVolumes: 2, volumesDeclared: true,
  extractedEntities: 8, expectedProfiles: 8,
};

beforeEach(() => {
  vi.clearAllMocks();
  hasSource.mockResolvedValue(true);
  readSourceManifest.mockResolvedValue({ chapters: new Array(40).fill("chapters/x.md"), digests: {} });
  query.mockResolvedValue([{ graph_id: "test-book", blob_key: "s3://b/test-book/rev1/" }]);
  queryStrict.mockResolvedValue([{ n: 8 }]);
  readCapabilityFile.mockResolvedValue(THIN_SKILL);
  readNovelLocator.mockResolvedValue(LOCATOR);
});

describe("回读采集", () => {
  it.each(["retryable", "legacy", "permanent"])("按原文容缺统计，调用失败保持未完成（标记=%s）", async kind => {
    const baseGraph = fakeGraph({ ...LANDED, "c.summary IS NOT NULL": 157, "HAS_CHAPTER]->(c:Chapter) RETURN": 318 });
    const graph = { executeRead: vi.fn(async (cypher: string) => {
      if (cypher.includes("c.card_unavailable = true")) {
        const permanentOnly = cypher.includes("c.card_unavailable_kind = 'permanent'");
        return [{ n: !permanentOnly || kind === "permanent" ? 10 : 0 }];
      }
      return baseGraph.executeRead(cypher);
    }) };
    const facts = { ...await collectDeconstructionFacts({ ...BASE, indexChapters: 318, graph: graph as never }), analysisChapters: 167 };
    expect(facts.chapterNodesWithSummary).toBe(157);
    expect(facts.chaptersUnanalyzable).toBe(kind === "permanent" ? 10 : 0);
    const gate = runMasterGates("chronicler", facts).find(gate => gate.id === "chapter-cards-complete");
    expect(gate?.ok).toBe(kind === "permanent");
    expect(auditDeconstruction(facts).completion?.skippedChapters).toBe(kind === "permanent" ? 10 : 0);
  });

  it.each(["chaptering", "outlining"])("新增十章调用失败时留在纪事师，不用旧成功章卡推进脉络师（恢复=%s）", async resumeFromStage => {
    readSourceManifest.mockResolvedValue({ chapters: new Array(318).fill("chapters/x.md"), digests: {} });
    const baseGraph = fakeGraph({ ...LANDED, "c.summary IS NOT NULL": 157, "HAS_CHAPTER]->(c:Chapter) RETURN": 318 });
    const graph = { executeRead: async (cypher: string) => cypher.includes("c.card_unavailable = true")
      ? [{ n: cypher.includes("c.card_unavailable_kind = 'permanent'") ? 0 : 10 }]
      : baseGraph.executeRead(cypher) };
    const facts = { ...await collectDeconstructionFacts({ ...BASE, indexChapters: 318, graph: graph as never }), analysisChapters: 167 };
    const weaver = vi.fn(), complete = vi.fn(), failed = vi.fn();
    const result = await runDeconstruction({
      slug: BASE.slug, title: "保留成果", graphId: BASE.graphId, sourceBlobKey: "saved-source/", resumeFromStage,
      handlers: { chronicler: async () => undefined, weaver }, collectFacts: async () => facts,
      state: { advanceStage: async () => undefined, reportStageProgress: async () => undefined, reportUsage: async () => undefined,
        pausePartialDeconstruction: async () => undefined, failDeconstruction: failed, completeDeconstruction: complete },
    });
    expect(result).toMatchObject({ ok: false, stage: "chaptering", failedMaster: "chronicler" });
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ stage: "chaptering", reason: expect.stringContaining("157 章有摘要") }));
    expect(weaver).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(facts.chapterNodesWithSummary).toBe(157);
  });

  it("从脉络师失败位置恢复时先补纪事师缺项，再继续原有局部范围", async () => {
    readSourceManifest.mockResolvedValue({ chapters: new Array(318).fill("chapters/x.md"), digests: {} });
    let repaired = false;
    const graph = { executeRead: async (cypher: string) => {
      if (cypher.includes("c.card_unavailable = true")) return [{ n: !repaired && !cypher.includes("c.card_unavailable_kind = 'permanent'") ? 10 : 0 }];
      return fakeGraph({ ...LANDED, "c.summary IS NOT NULL": repaired ? 167 : 157,
        "HAS_CHAPTER]->(c:Chapter) RETURN": 318, COVERS: 167 }).executeRead(cypher);
    } };
    const order: string[] = [];
    const complete = vi.fn(), failed = vi.fn(), pausePartial = vi.fn();
    const result = await runDeconstruction({
      slug: BASE.slug, title: "保留成果", graphId: BASE.graphId, sourceBlobKey: "saved-source/", resumeFromStage: "outlining",
      scope: { scopeChapters: 167, bookChapters: 318 },
      handlers: { chronicler: async () => { order.push("chronicler"); repaired = true; }, weaver: async () => { expect(repaired).toBe(true); order.push("weaver"); } },
      collectFacts: async () => ({ ...await collectDeconstructionFacts({ ...BASE, indexChapters: 318, graph: graph as never }), analysisChapters: 167 }),
      state: { advanceStage: async () => undefined, reportStageProgress: async () => undefined, reportUsage: async () => undefined,
        pausePartialDeconstruction: pausePartial, failDeconstruction: failed, completeDeconstruction: complete },
    });
    expect(order).toEqual(["chronicler", "weaver"]);
    expect(result).toMatchObject({ ok: true, partial: true });
    expect(pausePartial).toHaveBeenCalledWith(expect.objectContaining({ scopeChapters: 167, bookChapters: 318 }));
    expect(failed).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it("数字全部来自图谱/对象存储/PG/skill，不是调用方传进来的", async () => {
    const facts = await collectDeconstructionFacts({ ...BASE, expectedProfiles:0, graph: fakeGraph(LANDED) as never });
    expect(facts.graphNodes).toBe(1);
    expect(facts.entityTypes).toBe(7);
    expect(facts.relationTypes).toBe(NOVEL_RELATION_TYPES.length);
    expect(facts.chapterNodesWithSummary).toBe(40);
    expect(facts.entityRelationEdges).toBe(9);
    expect(facts.expectedProfiles).toBe(facts.entityNodes);
    expect(facts.skillLocated).toBe(true);
    expect(readNovelLocator).toHaveBeenCalledWith("source", "test-book");
    expect(facts.registeredProfiles).toBe(8);
    expect(facts.storedChapters).toBe(40);
    expect(facts.assetHasBlobKey).toBe(true);
  });

  it("图谱读不通 → 按 0 计而不是抛：读不到就等于没落地", async () => {
    const broken = { executeRead: vi.fn(async () => { throw new Error("Neo4j down"); }) };
    const facts = await collectDeconstructionFacts({ ...BASE, graph: broken as never });
    expect(facts.graphNodes).toBe(0);
    expect(facts.entityNodes).toBe(0);
  });

  it("母本 manifest 缺失 → storedChapters 为 0（不数本地目录）", async () => {
    readSourceManifest.mockResolvedValue(null);
    const facts = await collectDeconstructionFacts({ ...BASE, graph: fakeGraph(LANDED) as never });
    expect(facts.storedChapters).toBe(0);
  });

  it("清单存储故障必须保留，不能误报入库章数为零", async () => {
    const error = new Error("GetObject TooManyRequests HTTP 429");
    readSourceManifest.mockRejectedValue(error);
    await expect(collectDeconstructionFacts({ ...BASE, graph: fakeGraph(LANDED) as never })).rejects.toBe(error);
  });

  it("清单存在性查询失败不能当成母本未入库", async () => {
    const error = new Error("HeadObject TooManyRequests HTTP 429");
    hasSource.mockRejectedValue(error);
    await expect(collectDeconstructionFacts({ ...BASE, graph: fakeGraph(LANDED) as never })).rejects.toBe(error);
  });

  it("skill 读不到、书记录上没有目录、或目录指向别的 skill → 判为找不到这本书", async () => {
    readCapabilityFile.mockRejectedValueOnce(new Error("ENOENT"));
    expect((await collectDeconstructionFacts({ ...BASE, graph: fakeGraph(LANDED) as never })).skillLocated).toBe(false);
    readNovelLocator.mockResolvedValueOnce(null);
    expect((await collectDeconstructionFacts({ ...BASE, graph: fakeGraph(LANDED) as never })).skillLocated).toBe(false);
    readNovelLocator.mockResolvedValueOnce({ ...LOCATOR, skill: "novel-source-other" });
    expect((await collectDeconstructionFacts({ ...BASE, graph: fakeGraph(LANDED) as never })).skillLocated).toBe(false);
  });
});

describe("判定", () => {
  it("图谱已有档案但 PG 名册为空，或名册读失败，专家团验收必须失败", async () => {
    for (const broken of [false, true]) {
      if (broken) queryStrict.mockRejectedValue(new Error("PG unavailable"));
      else queryStrict.mockResolvedValue([{ n: 0 }]);
      const result = await auditDeconstructionRun({ ...BASE, graph: fakeGraph(LANDED) as never });
      expect(result.report.softWarnings).toContainEqual(expect.objectContaining({ id: "expert-team-registered", ok: false }));
    }
  });
  it("全部落地 → 验收通过", async () => {
    const { report } = await auditDeconstructionRun({ ...BASE, graph: fakeGraph(LANDED) as never });
    expect(report.passed).toBe(true);
    expect(report.hardFailures).toEqual([]);
  });

  it("那次「全绿但空」的运行 → 验收必须不通过", async () => {
    /**
     * 真实状态：图谱里只有 1440 个空壳 Chapter（RAG 分块器建的锚点），
     * 没有 Graph 节点、没有本体、没有实体、没有边，skill 里 agents 是 0。
     */
    readCapabilityFile.mockResolvedValue(JSON.stringify({ summary: { agents: [] } }));
    const { report, reason } = await auditDeconstructionRun({
      ...BASE,
      indexChapters: 1440, indexVolumes: 1, volumesDeclared: false,
      extractedEntities: 21, expectedProfiles: 21,
      graph: fakeGraph({}) as never,
    });
    expect(report.passed).toBe(false);
    const failed = report.hardFailures.map((f) => f.id);
    for (const id of [
      "graph-node-present", "ontology-installed", "chapter-cards-complete",
      "cycles-cover-all-chapters", "outline-assets-stored",
      "entities-extracted",
    ]) {
      expect(failed, `${id} 应当拦下`).toContain(id);
    }
    expect(reason).toMatch(/失败于「/u);
  });

  it("未提取到关系时提示复核，不阻断其他资产", async () => {
    const { report } = await auditDeconstructionRun({
      ...BASE,
      graph: fakeGraph({ ...LANDED, "-[r]->(b:Entity": 0, "MATCH (a)-[r]->(:Entity": 0 }) as never,
    });
    expect(report.passed).toBe(true);
    expect(report.softWarnings.map((f) => f.id)).not.toContain("relations-are-edges");
  });

  it("单点缺失也拦得住：章纲没落库（Chapter 是空壳）", async () => {
    const { report } = await auditDeconstructionRun({
      ...BASE,
      graph: fakeGraph({ ...LANDED, "c.summary IS NOT NULL": 0 }) as never,
    });
    expect(report.passed).toBe(false);
    expect(report.hardFailures.map((f) => f.id)).toContain("chapter-cards-complete");
  });

  it("单点缺失也拦得住：本体没建", async () => {
    const { report } = await auditDeconstructionRun({
      ...BASE,
      graph: fakeGraph({ ...LANDED, EntityType: 0, RelationType: 0 }) as never,
    });
    expect(report.passed).toBe(false);
    expect(report.hardFailures.map((f) => f.id)).toContain("ontology-installed");
  });

  it("未识别到卷是软告警，不拦路", async () => {
    const { report } = await auditDeconstructionRun({
      ...BASE, indexVolumes: 1, volumesDeclared: false,
      graph: fakeGraph({ ...LANDED, Volume: 1 }) as never,
    });
    expect(report.passed).toBe(true);
    expect(report.softWarnings.map((w) => w.id)).toContain("index-volumes-declared");
  });

  it("报告是全量的：通过与否都列出每一条断言的期望值与实际值", async () => {
    const { report } = await auditDeconstructionRun({ ...BASE, graph: fakeGraph(LANDED) as never });
    expect(report.results.length).toBe(DECONSTRUCTION_GATES.length);
    for (const result of report.results) {
      expect(result.expected).toBeTruthy();
      expect(result.actual).toBeTruthy();
    }
  });
});

 it("章节已保存但世界观或专家仍待处理时不签发完成回执", async () => {
  for (const pending of ["worldviewState", "expertsState"]) {
    const base = fakeGraph(LANDED);
    const graph = { executeRead: async (cypher: string) => cypher.includes("AS openingStored")
      ? [{ openingStored: true, outlineStored: true, extractionStored: true,
          worldviewState: "ready", expertsState: "ready", [pending]: "pending" }]
      : base.executeRead(cypher) };
    const { report } = await auditDeconstructionRun({ ...BASE, graph: graph as never });
    expect(report.passed).toBe(false);
    expect(report.completion?.assetsProcessed).toBe(false);
  }
});

/**
 * 图谱连不上 ≠ 图谱是空的。
 *
 * 2026-09-21 实测：Docker VM 内存吃紧，Neo4j 被 OOM 杀后自动重启（那天 26 次），
 * 拆书正好撞上。验收的二十几条判据全部来自图谱，连接断了就全数成 0，
 * 于是报出来的是「期望 364 章被循环覆盖，实际 8 个循环覆盖 235 章」——
 * 读起来像模型没干活，真实原因（数据库不在）只躺在 warn 日志里。
 *
 * 这一组盯的就是这条界线：查询本身出错照旧按 0 计并判不通过，
 * 连不上则整批作废、把真实原因抛出来。
 */
describe("图谱连不上时不出验收结论", () => {
  const unreachable = (message: string, code?: string) => ({
    executeRead: vi.fn(async () => {
      const error = new Error(message) as Error & { code?: string };
      if (code) error.code = code;
      throw error;
    }),
  });

  for (const [label, message, code] of [
    ["连接被服务端关闭", "Connection was closed by server", undefined],
    ["连不上", "Failed to connect to server. Caused by: connect ECONNREFUSED 127.0.0.1:7687", undefined],
    ["连接被重置", "read ECONNRESET", undefined],
    ["驱动判定服务不可用", "boom", "ServiceUnavailable"],
    ["会话过期", "boom", "Neo.ClientError.Security.SessionExpired"],
  ] as const) {
    it(`${label} → 抛「本次验收作废」，不冒充内容不达标`, async () => {
      await expect(collectDeconstructionFacts({
        ...BASE, graph: unreachable(message, code) as never,
      })).rejects.toThrow(/图谱连不上，本次验收作废/);
    });
  }

  it("查询本身出错仍然按 0 计、仍然判不通过 —— 原设计的意图不变", async () => {
    // 这类错误是读侧 bug 或数据形状问题，「数不出来」就等于「没落地」，
    // 跳过验收才是危险的：那次 1440 章的空产出就是这么溜过去的。
    const badQuery = {
      executeRead: vi.fn(async () => {
        const error = new Error("Invalid input 'X': expected an identifier") as Error & { code?: string };
        error.code = "Neo.ClientError.Statement.SyntaxError";
        throw error;
      }),
    };
    const facts = await collectDeconstructionFacts({ ...BASE, graph: badQuery as never });
    expect(facts.graphNodes).toBe(0);
    expect(facts.chapterNodesWithSummary).toBe(0);
  });
});
