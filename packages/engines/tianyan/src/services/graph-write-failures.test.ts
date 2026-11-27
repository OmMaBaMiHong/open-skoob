/**
 * 图谱写入失败不再静默。
 *
 * 回归 2026-08-29 审计：本文件曾有 25 处 `catch {}` —— 写失败不抛、不打日志。
 * `upsertBook` 五步里有三步（世界观设定、卷、39 条设定）全走静默 catch，
 * 于是一本 1440 章的书可以"成功"落库成**只有一个 Graph 节点**，
 * 工作流一路绿到 `succeeded`，没有任何人知道。
 *
 * 现在分两类，两类都必须留下真实报错：
 *   - 书模板落地路径（设定/卷/章/画像/关系）→ **抛**；
 *   - 外围写入（活动记录、别名链接、删除清理）→ 降级，但 warn 出真实原因。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GraphBuilderService } from "./graph-builder.js";

const BOOM = new Error("Neo4j 连接被拒绝");

/** 所有写查询都失败的假 neo4j。 */
function brokenNeo4j() {
  return {
    executeWrite: vi.fn(async () => { throw BOOM; }),
    executeRead: vi.fn(async () => { throw BOOM; }),
  };
}

function builder(neo4j: ReturnType<typeof brokenNeo4j>): GraphBuilderService {
  return new GraphBuilderService(neo4j as never);
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe("落地路径的写失败必须抛", () => {
  it("设定节点 —— upsertBook 的 39 条设定全靠它，静默失败等于设定库空着", async () => {
    const g = builder(brokenNeo4j());
    await expect(g.registerSetting({
      domain: "location", name: "初圣宗",
      content: "魔门七宗之一，弟子以贡献点换取功法与资源，宗门规矩苛刻。",
      form: "category", source: "deconstruction",
    })).rejects.toThrow(/设定节点 写入失败：Neo4j 连接被拒绝/u);
  });

  it("卷节点", async () => {
    const g = builder(brokenNeo4j());
    await expect(g.upsertVolumeNodes("bk", [
      { volumeNum: 1, title: "第一卷 入宗", summary: "吕阳拜入初圣宗。" },
    ])).rejects.toThrow(/卷节点 写入失败/u);
  });

  it("章节节点", async () => {
    const g = builder(brokenNeo4j());
    await expect(g.upsertChapterPlanNodes("bk", [
      { chapterNum: 1, title: "百世书", endingHook: "百世书翻开第一页。" },
    ])).rejects.toThrow(/章节节点 写入失败/u);
  });

  it("智能体画像 —— 专家团档案写不进去必须停，不能留半个空壳", async () => {
    const g = builder(brokenNeo4j());
    await expect(g.writeAgentProfileToGraph("bk", {
      name: "吕阳", persona: "初圣宗外门弟子", bio: "带着百世书重生。",
    })).rejects.toThrow(/智能体画像 写入失败/u);
  });

  it("角色画像", async () => {
    const g = builder(brokenNeo4j());
    await expect(g.writeRoleProfileToGraph("bk", { name: "玉素真", profile: "玉枢剑阁传人。" }))
      .rejects.toThrow(/角色画像 写入失败/u);
  });

  it("派生关系边", async () => {
    const g = builder(brokenNeo4j());
    await expect(g.writeBelongsToEdge("bk", "初圣宗", "补天峰"))
      .rejects.toThrow(/派生关系边 写入失败/u);
  });
});

describe("外围写入降级，但必须留下真实报错", () => {
  const cases: ReadonlyArray<[string, (g: GraphBuilderService) => Promise<unknown>, RegExp]> = [
    ["书简介", (g) => g.setBookSynopsis("bk", "标题", "简介"), /书简介 跳过/u],
    ["书—设定关联", (g) => g.markBookSetting("bk", "初圣宗"), /书—设定关联 跳过/u],
    ["书—模板关联", (g) => g.markBookTemplate("bk", "skill-1"), /书—模板关联 跳过/u],
    ["书图谱清理", (g) => g.removeBookGraph("bk"), /书图谱清理 跳过/u],
  ];

  for (const [label, run, pattern] of cases) {
    it(`${label} 失败不抛，但打出服务端原话`, async () => {
      const g = builder(brokenNeo4j());
      await expect(run(g)).resolves.not.toThrow();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(pattern));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Neo4j 连接被拒绝"));
    });
  }

  it("降级的日志里一定有原因 —— 不允许出现只写「跳过」不写为什么", async () => {
    const g = builder(brokenNeo4j());
    await g.setBookSynopsis("bk", "标题", "简介");
    const messages = warn.mock.calls.map((c) => String(c[0]));
    expect(messages.every((m) => m.includes("："))).toBe(true);
    expect(messages.some((m) => m.includes(BOOM.message))).toBe(true);
  });
});

describe("内容门槛与写失败是两回事", () => {
  it("设定内容太薄 → 跳过且不写库，但这不是错误（不抛）", async () => {
    const neo4j = brokenNeo4j();
    const g = builder(neo4j);
    // 净长度 < 20 字符的设定本就不入库，压根不该走到写查询。
    await expect(g.registerSetting({
      domain: "relation", name: "敌对", content: "敌对",
      form: "category", source: "deconstruction",
    })).resolves.toBeUndefined();
    expect(neo4j.executeWrite).not.toHaveBeenCalled();
  });

  it("没有卷 / 没有章 → 直接返回，不因为空输入而炸", async () => {
    const neo4j = brokenNeo4j();
    const g = builder(neo4j);
    await expect(g.upsertVolumeNodes("bk", [])).resolves.toBeUndefined();
    await expect(g.upsertChapterPlanNodes("bk", [])).resolves.toBeUndefined();
    expect(neo4j.executeWrite).not.toHaveBeenCalled();
  });
});


describe("open profile assets", () => {
  it("writes source-scoped identity and optional extension payloads", async () => {
    const write = vi.fn(async (..._args: unknown[]) => []);
    const g = new GraphBuilderService({ executeWrite: write, executeRead: vi.fn(async (query: string) => query.includes("g:Graph") ? [{ rootId: "root" }] : [{ nodeId: "node-1", name: "过客", extra: '{"earlier":"fact"}' }]) } as never);
    await g.writeAgentProfileToGraph("book-1", { name: "过客", bio: "一句话", profileExtra: { newRule: ["镜中人"] }, fieldStates: { growth: "not-mentioned" }, sourceAssetRefs: ["asset:1"], sourceRevision: "rev:1" });
    expect(write.mock.calls[0]?.[0]).toContain("elementId(n) = $nodeId");
    expect(write.mock.calls[0]?.[1]).toMatchObject({ profileExtra: JSON.stringify({ earlier: "fact", newRule: ["镜中人"] }), replaceKnownFields: false });
  });
  it("reads partial profiles and preserves new properties", async () => {
    const read = vi.fn(async (..._args: unknown[]) => [{ n: { properties: { agent_uid: "stable-uid", name: "过客", graph_id: "book-1", persona: "", bio: "一句话", profileExtra: JSON.stringify({ uid: "untrusted-extra", newRule: ["镜中人"] }), fieldStates: JSON.stringify({ growth: "not-mentioned" }), sourceAssetRefs: '["asset:1"]', sourceRevision: "rev:1" } } }]);
    const g = new GraphBuilderService({ executeRead: read } as never);
    const result = await g.listAgentProfiles({ graphId: "book-1" });
    expect(result[0]?.uid).toBe("stable-uid");
    expect(result[0]?.profileExtra).toEqual({ uid: "untrusted-extra", newRule: ["镜中人"] });
    expect(result[0]?.bio).toBe("一句话");
    expect(result[0]?.fieldStates).toEqual({ growth: "not-mentioned" });
    expect(read.mock.calls[0]?.[0]).toContain("MATCH (n:Entity {graph_id: $graphId})");
    expect(read.mock.calls[0]?.[0]).not.toMatch(/\bOR\b/u);
  });
});
