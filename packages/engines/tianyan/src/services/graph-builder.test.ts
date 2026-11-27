import { describe, expect, it, vi } from "vitest";
import { GraphBuilderService } from "./graph-builder";

function makeService() {
  const executeWrite = vi.fn().mockResolvedValue([]);
  const executeRead = vi.fn().mockResolvedValue([]);
  const neo4j = { executeWrite, executeRead } as never;
  const service = new GraphBuilderService(
    neo4j,
    {} as never,
    {} as never,
  );
  return { service, executeWrite, executeRead };
}

it("Skill cards project display fields without reading the node or body", async () => {
  const { service, executeRead } = makeService();
  executeRead.mockResolvedValue([{ id: "skill-1", name: "模板", description: "摘要", whenToUse: "二创", source: "platform", updatedAt: "today" }]);
  expect(await service.listSkillCards()).toEqual([{ id: "skill-1", name: "模板", description: "摘要", whenToUse: "二创", source: "platform", updatedAt: "today" }]);
  const cypher = String(executeRead.mock.calls[0]?.[0]);
  expect(cypher).not.toMatch(/RETURN\s+s\s|s\.body|properties\(s\)/u);
  expect(cypher).toContain("s.id AS id");
});

describe("GraphBuilderService.loadBookTemplate", () => {
  it("分开分页读取完整字段，保留后续页与长引用尾部", async () => {
    const { service, executeRead } = makeService();
    const fullProfile = "完整引用".repeat(2000) + "末尾关键因果";
    executeRead
      .mockResolvedValueOnce([{ _cursor: "type-1", name: "人类", description: fullProfile, attributes: ["身份"] }])
      .mockResolvedValueOnce(Array.from({ length: 128 }, (_, i) => ({ _cursor: `entity-${i}`, name: `角色${i}`, persona: fullProfile })))
      .mockResolvedValueOnce([{ _cursor: "entity-last", name: "最后角色", persona: fullProfile }])
      .mockResolvedValueOnce([{ _cursor: "relation-1", source: "角色0", target: "最后角色", relation: "KNOWS" }]);
    const result = await service.loadBookTemplate("graph-1");
    expect(result.entityTypes[0]?.description).toBe(fullProfile);
    expect(result.entities).toHaveLength(129);
    expect(result.entities.at(-1)).toMatchObject({ name: "最后角色", persona: fullProfile });
    expect(result.relations).toEqual([{ source: "角色0", target: "最后角色", relation: "KNOWS" }]);
    expect(executeRead).toHaveBeenCalledTimes(4);
    expect(executeRead.mock.calls[2]?.[1]).toMatchObject({ after: "entity-127" });
    const queries = executeRead.mock.calls.map(([sql]) => String(sql));
    expect(queries.every(sql => sql.includes("LIMIT 128"))).toBe(true);
    expect(queries.some(sql => /RETURN\s+[tn]\b/.test(sql))).toBe(false);
    expect(queries.join("\n")).not.toContain("profile_extra");
    expect(queries.join("\n")).not.toContain("substring");
  });

  it("分页读取失败必须报错，不能把未读完的母本当空内容", async () => {
    const { service, executeRead } = makeService();
    executeRead.mockRejectedValueOnce(new Error("graph unavailable"));
    await expect(service.loadBookTemplate("graph-1")).rejects.toThrow("graph unavailable");
  });
});

describe("GraphBuilderService.createRootNode", () => {
  it("意图卡确认时建图谱首节点(Book 根节点,含书名/题材/方向)", async () => {
    const { service, executeWrite } = makeService();
    await service.createRootNode("graph-1", {
      name: "诡异复苏：舔狗应有尽有",
      attributes: { genre: "灵异复苏", direction: "热血升级流" },
    });
    expect(executeWrite).toHaveBeenCalledWith(
      expect.stringContaining("CREATE (r:Book"),
      expect.objectContaining({
        graphId: "graph-1",
        name: "诡异复苏：舔狗应有尽有",
        attributes: expect.stringContaining("热血升级流"),
      }),
    );
  });
});

describe("GraphBuilderService.clearChapterSource", () => {
  it("reports a failed deletion projection to the synchronization caller", async () => {
    const { service, executeWrite } = makeService();
    executeWrite.mockRejectedValueOnce(new Error("graph unavailable"));
    await expect(service.clearChapterSource("graph-1", 7)).rejects.toThrow("graph unavailable");
  });

  it("clears only the scoped chapter source reference and preserves its node semantics", async () => {
    const { service, executeWrite } = makeService();

    await service.clearChapterSource("graph-1", 7);

    const [query, params] = executeWrite.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(query).toContain("MATCH (c:Chapter {graph_id: $graphId, number: $number})");
    expect(query).toContain("SET c.object_path = null, c.content_sha256 = null, c.word_count = 0");
    expect(query).toContain("REMOVE c.content");
    for (const forbidden of ["MERGE", "CREATE", "DELETE", "c.title =", "c.summary =", "c.content =", "HAS_CHAPTER"]) {
      expect(query).not.toContain(forbidden);
    }
    expect(params).toEqual({ graphId: "graph-1", number: 7 });
  });
});

describe("GraphBuilderService.extractChunkEntities", () => {
  it("对文本做 NER 并返回清理后的实体名+类型(过滤描述性事件短语)", async () => {
    const executeWrite = vi.fn().mockResolvedValue([]);
    const executeRead = vi.fn().mockResolvedValue([]); // getOntology 返回空
    const neo4j = { executeWrite, executeRead } as never;
    const textProcessor = { splitText: vi.fn().mockReturnValue(["正文"]) };
    const nerExtractor = {
      extract: vi.fn().mockResolvedValue({
        entities: [
          { name: "林七", type: "人类", attributes: {} },
          { name: "首次撞鬼", type: "事件", attributes: {} }, // 描述性事件 → 过滤
        ],
        relations: [],
      }),
    };
    const service = new GraphBuilderService(neo4j, nerExtractor as never, textProcessor as never);
    const result = await service.extractChunkEntities("graph-1", "正文");
    expect(result).toEqual([{ name: "林七", type: "人类" }]);
    expect(textProcessor.splitText).toHaveBeenCalled();
    expect(nerExtractor.extract).toHaveBeenCalled();
  });
});

it("NER relations share governance, quarantine unknown labels, and isolate book entities",async()=>{
  const executeWrite=vi.fn(async()=>[]),executeRead=vi.fn(async()=>[]);
  const service=new GraphBuilderService({executeWrite,executeRead} as never,{extract:async()=>({entities:[{name:"甲",type:"Character",attributes:{}},{name:"乙",type:"Character",attributes:{}}],relations:[{source:"甲",target:"乙",type:"同盟",fact:"订立盟约"},{source:"甲",target:"乙",type:"随便新关系",fact:"原始证据"}]})} as never,{splitText:()=>["正文"]} as never);
  await service.addText("book-a","正文");
  const calls=executeWrite.mock.calls as unknown as Array<[string,any]>;
  expect(calls.some(([sql])=>sql.includes("MERGE (n:Entity {graph_id: $graphId, name: $name})"))).toBe(true);
  expect(calls.some(([sql])=>sql.includes("[e:ALLIED_WITH]"))).toBe(true);
  expect(calls.some(([sql])=>sql.includes("CREATE (a)-[r:"))).toBe(false);
  expect(calls.some(([sql,params])=>sql.includes("WritingObservation") && JSON.stringify(params).includes("随便新关系"))).toBe(true);
});
