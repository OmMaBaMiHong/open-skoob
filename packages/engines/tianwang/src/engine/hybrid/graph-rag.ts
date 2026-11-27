import { createHash } from "node:crypto";
/**
 * 统一 RAG 查询模块（Graph RAG）——图谱检索的唯一入口。
 * ============================================================
 * 所有"查书"都走这里：作者聊天问答、写书（章纲前/正文前/仿真准备）、
 * 拆书（RAG 预检索）、智能体工具（query_book_graph）。
 *
 * 管线（与 TianwangHybridRetriever 同构，但独立封装 + 图谱关联补充）：
 *   embed 查询 → 图谱向量检索(vectorSearch) + 全文检索(fulltextSearch)
 *   → RRF 融合 → bge-reranker 重排（本地不可用退化为 RRF 顺序）
 *   → graphLookup 按 chapterNumber/nodeUuid 回查图谱 Chapter/Entity 节点
 *   → 返回命中块 + 图谱归属（供注入上下文/回答）。
 *
 * 存储说明：chunk 与图谱在同一个 Neo4j（TianwangChunk 节点按 bookId 隔离，
 * nodeUuid 预留挂图谱实体）。统一后检索命中即关联回图谱节点。
 */
import { rrfFuse } from "./fusion.js";
import { chunkTianwangChapter } from "./chunking.js";
import type { TianwangChunkStore, TianwangScoredChunk, TianwangChunkInput } from "./neo4j-chunk-store.js";
import type { TianwangEmbedder } from "./embeddings.js";
import type { TianwangReranker } from "./reranker.js";

/** 命中块的图谱归属信息（server 注入 graphLookup 回查填充）。 */
export interface GraphRagNodeInfo {
  readonly chapter?: { readonly elementId?: string; readonly title?: string; readonly summary?: string } | null;
  readonly entity?: { readonly elementId?: string; readonly name?: string; readonly type?: string; readonly persona?: string } | null;
}

export interface GraphRagHit {
  readonly chunk: TianwangScoredChunk;
  readonly score: number;
  /** 图谱关联（graphLookup 结果；未注入/未命中为 null）。 */
  readonly graph: GraphRagNodeInfo | null;
}

export interface GraphRagDeps {
  /** 底座唯一存储:向量+全文召回 + 图谱硬关联回查(getChunkGraphNode 走 BELONGS_TO 边)。 */
  readonly chunkStore: Pick<TianwangChunkStore, "vectorSearch" | "fulltextSearch" | "getChunkGraphNode">;
  readonly embedder: TianwangEmbedder;
  /** 本地重排（bge-reranker-base）；缺省则只用 RRF 融合顺序。 */
  readonly reranker?: TianwangReranker;
  /** 旧软查回退（兼容未建 BELONGS_TO 边的历史 chunk）：命中块 → Chapter/Entity。 */
  readonly graphLookup?: (bookId: string, chunk: TianwangScoredChunk) => Promise<GraphRagNodeInfo | null>;
}

export interface GraphRagQuery {
  /** 检索隔离键(TianwangChunk.bookId);留空 = 全库检索。 */
  readonly bookId?: string;
  readonly query: string;
  /** 补充任务描述（如"提取本循环相关设定"），与 query 一起编码。 */
  readonly task?: string;
  /** 最终返回条数（默认 6）。 */
  readonly topK?: number;
  readonly vectorTopK?: number;
  readonly fulltextTopK?: number;
  readonly rerankCandidates?: number;
  readonly filters?: { readonly entityKind?: string; readonly agentType?: string; readonly genre?: string };
}

/** 底座召回依赖（召回+融合+重排的唯一实现，不依赖图谱回查）。 */
export interface GraphRagRecallDeps {
  readonly chunkStore: Pick<TianwangChunkStore, "vectorSearch" | "fulltextSearch">;
  readonly embedder: TianwangEmbedder;
  readonly reranker?: TianwangReranker;
}

export interface GraphRagRecallResult {
  readonly hit: TianwangScoredChunk;
  readonly score: number;
  readonly scoreSource: "reranker-logit" | "rrf-order";
}

export interface GraphRagFilters {
  readonly entityKind?: string;
  readonly agentType?: string;
  readonly genre?: string;
}

/**
 * 底座唯一召回：向量 + 全文双路召回 → RRF 融合 → bge 重排（缺省退化为 RRF 顺序）。
 * queryGraphRAG / searchCollection / TianwangHybridRetriever 全部经此,不允许第二套检索。
 */
export async function recallGraphChunks(
  deps: GraphRagRecallDeps,
  input: {
    readonly bookId?: string;
    readonly text: string;
    readonly vectorTopK?: number;
    readonly fulltextTopK?: number;
    readonly rerankCandidates?: number;
    readonly filters?: GraphRagFilters;
    /** Exclude current/future chapters before candidate truncation and reranking. */
    readonly beforeChapter?: number;
  },
): Promise<GraphRagRecallResult[]> {
  if (input.beforeChapter !== undefined && (!Number.isSafeInteger(input.beforeChapter) || input.beforeChapter < 1)) {
    throw new Error("Graph recall beforeChapter must be a positive integer.");
  }
  const vectorTopK = Math.max(1, input.vectorTopK ?? 24);
  const fulltextTopK = Math.max(1, input.fulltextTopK ?? 24);
  const rerankCandidates = Math.max(1, input.rerankCandidates ?? 12);

  // 向量 + 全文双路召回；embedding 服务不可用（本地离线）时降级为纯全文检索。
  let queryEmbedding: ReadonlyArray<number> | undefined;
  try {
    [queryEmbedding] = await deps.embedder.embed([input.text]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[graph-rag] embedder unavailable, fallback to fulltext-only: ${message}`);
  }
  const fulltextHits = await deps.chunkStore.fulltextSearch(input.bookId ?? "", input.text, fulltextTopK, input.filters);
  const vectorHits = queryEmbedding
    ? await deps.chunkStore.vectorSearch(input.bookId ?? "", queryEmbedding, vectorTopK, input.filters)
    : [];

  // RRF 融合（向量 + 全文双路召回去重）。
  const byId = new Map<string, TianwangScoredChunk>();
  for (const hit of [...vectorHits, ...fulltextHits]) byId.set(hit.id, hit);
  const fused = rrfFuse([vectorHits.map((hit) => hit.id), fulltextHits.map((hit) => hit.id)])
    .map((id) => byId.get(id))
    .filter((hit): hit is TianwangScoredChunk => hit !== undefined)
    .filter((hit) => input.beforeChapter === undefined || hit.chapterNumber < input.beforeChapter)
    .slice(0, rerankCandidates);

  // 重排（本地 bge-reranker；不可用退化为 RRF 顺序）。
  let scores: number[];
  let scoreSource: GraphRagRecallResult["scoreSource"] = "rrf-order";
  if (deps.reranker && fused.length > 0) {
    try {
      scores = await deps.reranker.rerank(input.text, fused.map((hit) => hit.text));
      if (scores.length !== fused.length || scores.some(score => !Number.isFinite(score))) throw new Error("invalid reranker scores");
      scoreSource = "reranker-logit";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[graph-rag] rerank skipped, fallback to RRF order: ${message}`);
      scores = fused.map((_hit, position) => fused.length - position);
    }
  } else {
    scores = fused.map((_hit, position) => fused.length - position);
  }
  return fused
    .map((hit, position) => ({ hit, score: scores[position] ?? 0, scoreSource }))
    .sort((left, right) => right.score - left.score || left.hit.id.localeCompare(right.hit.id));
}

/** 统一 RAG 查询：图谱向量 + 全文 + RRF 融合 + 重排 + 图谱关联。 */
export async function queryGraphRAG(
  deps: GraphRagDeps,
  input: GraphRagQuery,
): Promise<GraphRagHit[]> {
  const topK = Math.max(1, input.topK ?? 6);
  const text = [input.query, input.task].filter((value) => value?.trim()).join(" | ");

  // 底座唯一召回：向量+全文+RRF 融合+重排（recallGraphChunks——所有 RAG 入口共用）。
  const ranked = (await recallGraphChunks(deps, {
    bookId: input.bookId,
    text,
    vectorTopK: input.vectorTopK,
    fulltextTopK: input.fulltextTopK,
    rerankCandidates: input.rerankCandidates,
    filters: input.filters,
  })).slice(0, topK);

  // 图谱硬关联回查（1.1）:优先走 BELONGS_TO 边（getChunkGraphNode，图数据库原生一跳，
  // 精准命中即关联实体/章节）；边缺失退回 graphLookup 软查兼容历史 chunk。
  const resolveGraph = async (hit: TianwangScoredChunk): Promise<GraphRagNodeInfo | null> => {
    if (deps.chunkStore.getChunkGraphNode) {
      const byEdge = await deps.chunkStore.getChunkGraphNode(hit.id).catch(() => null);
      if (byEdge) return byEdge;
    }
    if (deps.graphLookup) {
      return await deps.graphLookup(input.bookId ?? "", hit).catch(() => null);
    }
    return null;
  };
  const withGraph = await Promise.all(ranked.map(async ({ hit, score }) => ({
    hit,
    score,
    graph: await resolveGraph(hit),
  })));
  return withGraph.map(({ hit, score, graph }) => ({ chunk: hit, score, graph }));
}

/** 把命中块整理成注入上下文的文本（正文/章纲/问答共用）。 */
export function renderGraphRagHits(hits: ReadonlyArray<GraphRagHit>, limitChars = 1500): string {
  const lines: string[] = [];
  let budget = limitChars;
  for (const { chunk, graph } of hits) {
    const head = graph?.entity?.name
      ? `[实体:${graph.entity.name}]`
      : graph?.chapter?.title
        ? `[第${chunk.chapterNumber}章 ${graph.chapter.title}]`
        : `[第${chunk.chapterNumber}章]`;
    const text = chunk.text.trim();
    const line = `- ${head} ${text.slice(0, budget)}`;
    if (budget <= 0) break;
    lines.push(line);
    budget -= line.length;
  }
  return lines.join("\n");
}

/** NER 抽取回调(tianyan 注入):块文本 → 实体名+类型,不写节点。 */
export type GraphRagEntityExtractor = (text: string) => Promise<ReadonlyArray<{ name: string; type: string }>>;

export interface GraphRagIngestDeps {
  readonly chunkStore: Pick<TianwangChunkStore, "upsertChunks" | "linkChunkGraph"> & Partial<Pick<TianwangChunkStore, "replaceChapterChunks">>;
  readonly replaceChapter?: boolean;
  readonly embedder: TianwangEmbedder;
  /** NER 抽取(可选):缺省只入库正文块,不建实体边。 */
  readonly extractEntities?: GraphRagEntityExtractor;
}

export interface GraphRagIngestInput {
  /** 检索隔离键(TianwangChunk.bookId)。 */
  readonly bookId: string;
  /** 图谱命名空间(Chapter/Entity 的 graph_id)——显式传入,统一 graph_id。 */
  readonly graphId: string;
  readonly chapterNumber: number;
  readonly title: string;
  readonly text: string;
}

/**
 * 底座唯一入库(一个功能一个函数):切块 → 向量化 → upsert → 建 Chapter/Entity 边。
 * 写书单章增量、整书重建、灵感/画像集合全部经此,不允许第二套入库。
 */
export async function ingestChunks(
  deps: GraphRagIngestDeps,
  input: GraphRagIngestInput,
): Promise<{ chunkCount: number; entityEdgeCount: number }> {
  const pageChunks = chunkTianwangChapter({ chapterNumber: input.chapterNumber, text: input.text });
  if (pageChunks.length === 0) return { chunkCount: 0, entityEdgeCount: 0 };
  const vectors = await deps.embedder.embed(pageChunks.map((chunk) => chunk.text));
  const chunks: TianwangChunkInput[] = pageChunks.map((chunk, index) => ({
    id: `${input.bookId}:${input.chapterNumber}:${chunk.chunkIndex}`,
    chapterNumber: input.chapterNumber,
    chunkIndex: chunk.chunkIndex,
    title: input.title,
    text: chunk.text,
    // 真实正文指纹：以后同步时比对，内容没变就不重做向量化与实体抽取（以前是占位的 ch<N>）。
    chapterSha256: createHash("sha256").update(input.text).digest("hex"),
    embedding: vectors[index] ?? [],
    kind: "chapter",
  }));
  const chapterLinks = chunks.map((chunk) => ({ chunkId: chunk.id, chapterNumber: chunk.chapterNumber }));
  const entityLinks: Array<{ chunkId: string; entityName: string; entityType?: string }> = [];
  if (deps.extractEntities) {
    for (const chunk of chunks) {
      const entities = await deps.extractEntities(chunk.text).catch(() => []);
      for (const entity of entities) {
        if (entity.name?.trim()) entityLinks.push({ chunkId: chunk.id, entityName: entity.name.trim(), entityType: entity.type });
      }
    }
  }
  // Persist NER alongside atomically replaced vectors before the separate graph write.
  // A restart after link failure can then repair the projection without another model call.
  const storedChunks = deps.replaceChapter ? chunks.map(chunk => {
    const entities = entityLinks.filter(link => link.chunkId === chunk.id);
    return { ...chunk, graphEntityNames: entities.map(entity => entity.entityName),
      graphEntityTypes: entities.map(entity => entity.entityType || "Entity") };
  }) : chunks;
  if (deps.replaceChapter) {
    if (!deps.chunkStore.replaceChapterChunks) throw new Error("Chapter replacement is unavailable");
    await deps.chunkStore.replaceChapterChunks(input.bookId, input.chapterNumber, storedChunks);
  } else await deps.chunkStore.upsertChunks(input.bookId, storedChunks);

  const entityEdgeCount = await deps.chunkStore.linkChunkGraph(input.graphId, { chapterLinks, entityLinks });
  return { chunkCount: chunks.length, entityEdgeCount };
}
