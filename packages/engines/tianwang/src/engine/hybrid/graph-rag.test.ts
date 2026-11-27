import { describe, expect, it, vi } from "vitest";
import { queryGraphRAG, recallGraphChunks, renderGraphRagHits, ingestChunks, type GraphRagHit } from "./graph-rag.js";
import type { TianwangScoredChunk } from "./neo4j-chunk-store.js";

function chunk(id: string, chapterNumber: number, text: string): TianwangScoredChunk {
  return {
    id,
    chapterNumber,
    chunkIndex: 0,
    title: `第${chapterNumber}章`,
    text,
    chapterSha256: "digest",
    score: 0,
  };
}

const embedder = {
  modelId: "test-embedder",
  dimensions: 3,
  embed: vi.fn(async () => [[0.1, 0.2, 0.3]] as number[][]),
};

describe("recallGraphChunks chapter boundary", () => {
  it("removes current/future candidates before truncation and reranking", async () => {
    const hits = [chunk("future", 9, "未来秘密"), chunk("current", 3, "当前正文"), chunk("past-2", 2, "前文二"), chunk("past-1", 1, "前文一")];
    const rerank = vi.fn(async (_query: string, texts: ReadonlyArray<string>) => texts.map((_, i) => -i));
    const result = await recallGraphChunks({
      chunkStore: { vectorSearch: async () => hits, fulltextSearch: async () => hits },
      embedder, reranker: { modelId: "test", rerank },
    }, { text: "query", beforeChapter: 3, rerankCandidates: 2 });
    expect(result.map(entry => entry.hit.id)).toEqual(["past-2", "past-1"]);
    expect(rerank).toHaveBeenCalledWith("query", ["前文二", "前文一"]);
  });

  it("rejects invalid boundaries before calling providers", async () => {
    const embed = vi.fn(async () => [[0, 0, 0]]);
    await expect(recallGraphChunks({
      chunkStore: { vectorSearch: async () => [], fulltextSearch: async () => [] },
      embedder: { ...embedder, embed },
    }, { text: "query", beforeChapter: 0 })).rejects.toThrow(/beforeChapter.*positive integer/u);
    expect(embed).not.toHaveBeenCalled();
  });
});

describe("queryGraphRAG", () => {
  it("融合向量+全文双路召回并按 RRF 顺序返回,附带图谱关联", async () => {
    const vectorHits = [chunk("a", 1, "向量命中A"), chunk("b", 2, "向量命中B")];
    const fulltextHits = [chunk("b", 2, "全文命中B"), chunk("c", 3, "全文命中C")];
    const chunkStore = {
      vectorSearch: vi.fn(async () => vectorHits),
      fulltextSearch: vi.fn(async () => fulltextHits),
    };
    const graphLookup = vi.fn(async (_bookId: string, c: TianwangScoredChunk) =>
      c.id === "a" ? { entity: { name: "主角", type: "人物" } } : null,
    );

    const hits = await queryGraphRAG(
      { chunkStore, embedder, graphLookup },
      { bookId: "bk", query: "主角功法" },
    );

    // RRF: b 出现在双路(2/61) > a(1/61) > c(1/62)。
    expect(hits.map((h) => h.chunk.id)).toEqual(["b", "a", "c"]);
    expect(hits[1]?.graph?.entity?.name).toBe("主角");
    expect(hits[0]?.graph).toBeNull();
  });

  it("embedder 不可用时降级为纯全文检索", async () => {
    const fulltextHits = [chunk("b", 2, "全文命中B"), chunk("c", 3, "全文命中C")];
    const chunkStore = {
      vectorSearch: vi.fn(async () => []),
      fulltextSearch: vi.fn(async () => fulltextHits),
    };
    const failingEmbedder = {
      modelId: "test-embedder",
      dimensions: 3,
      embed: vi.fn(async () => {
        throw new Error("embedder down");
      }),
    };

    const hits = await queryGraphRAG(
      { chunkStore, embedder: failingEmbedder },
      { bookId: "bk", query: "主角" },
    );

    expect(hits.map((h) => h.chunk.id)).toEqual(["b", "c"]);
    expect(hits.every((h) => h.graph === null)).toBe(true);
  });

  it("topK 截断最终返回条数", async () => {
    const fulltextHits = [chunk("a", 1, "A"), chunk("b", 2, "B"), chunk("c", 3, "C")];
    const chunkStore = {
      vectorSearch: vi.fn(async () => []),
      fulltextSearch: vi.fn(async () => fulltextHits),
    };

    const hits = await queryGraphRAG(
      { chunkStore, embedder },
      { bookId: "bk", query: "x", topK: 2 },
    );

    expect(hits).toHaveLength(2);
  });

  it("优先走 BELONGS_TO 边查询关联图谱节点(不依赖 graphLookup 软查)", async () => {
    const fulltextHits = [chunk("a", 1, "正文A")];
    const chunkStore = {
      vectorSearch: vi.fn(async () => []),
      fulltextSearch: vi.fn(async () => fulltextHits),
      getChunkGraphNode: vi.fn(async () => ({ entity: { name: "林七", type: "人物" }, chapter: { title: "第一章" } })),
    };
    const graphLookup = vi.fn(async () => {
      throw new Error("不应回退 graphLookup 软查");
    });

    const hits = await queryGraphRAG(
      { chunkStore, embedder, graphLookup },
      { bookId: "bk", query: "主角" },
    );

    expect(hits[0]?.graph?.entity?.name).toBe("林七");
    expect(hits[0]?.graph?.chapter?.title).toBe("第一章");
    expect(chunkStore.getChunkGraphNode).toHaveBeenCalledWith("a");
    expect(graphLookup).not.toHaveBeenCalled();
  });
});

describe("renderGraphRagHits", () => {
  it("实体命中优先用实体名作前缀", () => {
    const hit: GraphRagHit = {
      chunk: chunk("a", 3, "内容"),
      score: 1,
      graph: { entity: { name: "林七" } },
    };
    expect(renderGraphRagHits([hit])).toContain("[实体:林七]");
  });

  it("无实体命中时回退章节标题前缀", () => {
    const hit: GraphRagHit = {
      chunk: chunk("b", 5, "内容"),
      score: 1,
      graph: { chapter: { title: "第五章" } },
    };
    expect(renderGraphRagHits([hit])).toContain("[第5章 第五章]");
  });

  it("无图谱关联时仅标注章节号", () => {
    const hit: GraphRagHit = { chunk: chunk("c", 9, "内容"), score: 1, graph: null };
    expect(renderGraphRagHits([hit])).toContain("[第9章]");
  });

  it("受字符预算限制截断正文", () => {
    const hit: GraphRagHit = {
      chunk: chunk("a", 1, "这是一段很长的正文内容需要被截断"),
      score: 1,
      graph: null,
    };
    const rendered = renderGraphRagHits([hit], 12);
    expect(rendered).toContain("这是一段很长的正文".slice(0, 12 - "[第1章] ".length));
    expect(rendered).not.toContain("需要被截断");
  });
});

describe("ingestChunks", () => {
  it("prepares embeddings before atomically replacing a chapter and keeps old chunks on embedding failure", async () => {
    const replaceChapterChunks = vi.fn(async () => undefined);
    const upsertChunks = vi.fn(async () => undefined);
    const linkChunkGraph = vi.fn(async () => 0);
    const embed = vi.fn().mockRejectedValueOnce(new Error("embedding unavailable")).mockResolvedValue([[0.1]]);
    const deps = { chunkStore: { replaceChapterChunks, upsertChunks, linkChunkGraph },
      embedder: { modelId: "test", dimensions: 1, embed }, replaceChapter: true };
    const input = { bookId: "b", graphId: "g", chapterNumber: 1, title: "title", text: "a complete chapter body" };
    await expect(ingestChunks(deps, input)).rejects.toThrow("embedding unavailable");
    expect(replaceChapterChunks).not.toHaveBeenCalled();
    expect(upsertChunks).not.toHaveBeenCalled();
    await ingestChunks(deps, input);
    expect(replaceChapterChunks).toHaveBeenCalledWith("b", 1, expect.arrayContaining([expect.objectContaining({ text: input.text, embedding: [0.1] })]));
    expect(upsertChunks).not.toHaveBeenCalled();
    expect(linkChunkGraph).toHaveBeenCalledOnce();
  });
  it("persists extracted entity evidence with replacement before a graph-link failure", async () => {
    const replaceChapterChunks = vi.fn(async () => undefined);
    const linkChunkGraph = vi.fn(async () => { throw new Error("graph link failed"); });
    const extractEntities = vi.fn(async () => [{ name: "林七", type: "人物" }]);
    await expect(ingestChunks({ chunkStore: { replaceChapterChunks, upsertChunks: vi.fn(), linkChunkGraph },
      replaceChapter: true, embedder, extractEntities },
      { bookId: "b", graphId: "g", chapterNumber: 1, title: "title", text: "chapter body" })).rejects.toThrow("graph link failed");
    expect(replaceChapterChunks).toHaveBeenCalledWith("b", 1, [expect.objectContaining({
      graphEntityNames: ["林七"], graphEntityTypes: ["人物"], embedding: [0.1, 0.2, 0.3],
    })]);
    expect(extractEntities).toHaveBeenCalledOnce();
  });
  it("切块+向量化+upsert+建 Chapter/Entity 边(底座唯一入库函数)", async () => {
    const upsertChunks = vi.fn(async () => undefined);
    const linkChunkGraph = vi.fn(async () => 2);
    const chunkStore = { upsertChunks, linkChunkGraph };
    const embedder = {
      modelId: "test",
      dimensions: 3,
      embed: vi.fn(async (texts: ReadonlyArray<string>) => texts.map(() => [0.1, 0.2, 0.3])),
    };
    const extractEntities = vi.fn(async () => [
      { name: "林七", type: "人物" },
      { name: "鬼物", type: "概念" },
    ]);
    const longText = Array.from({ length: 60 }, (_, i) => `第${i}句，林七遇到了鬼物。`).join("");

    const result = await ingestChunks(
      { chunkStore, embedder, extractEntities },
      { bookId: "book-1", graphId: "graph-1", chapterNumber: 3, title: "第三章", text: longText },
    );

    expect(result.chunkCount).toBeGreaterThan(0);
    expect(result.entityEdgeCount).toBe(2);
    expect(upsertChunks).toHaveBeenCalledWith("book-1", expect.any(Array));
    // graphId 显式传入建边(统一 graph_id),entityLinks 来自 NER 回调。
    expect(linkChunkGraph).toHaveBeenCalledWith("graph-1", {
      chapterLinks: expect.arrayContaining([{ chunkId: expect.any(String), chapterNumber: 3 }]),
      entityLinks: expect.arrayContaining([{ chunkId: expect.any(String), entityName: "林七", entityType: "人物" }]),
    });
  });
});
