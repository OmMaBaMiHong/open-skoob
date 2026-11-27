import { createHash } from "node:crypto";
import neo4j, { type Driver } from "neo4j-driver";
import {
  TianwangChunkStore,
  type TianwangChunkInput,
} from "./engine/hybrid/neo4j-chunk-store.js";
import {
  TianwangHybridRetriever,
  type TianwangChapterRetriever,
} from "./engine/hybrid/hybrid-retriever.js";
import type { TianwangIndexIO } from "./engine/hybrid/store.js";
import { TIANWANG_OPENAI_EMBEDDING_BATCH_SIZE, createOpenAiCompatibleEmbedder } from "./engine/hybrid/openai-embedder.js";
import {
  createTianwangEmbedder,
  type TianwangEmbedder,
} from "./engine/hybrid/embeddings.js";
import {
  createTianwangReranker,
  type TianwangReranker,
} from "./engine/hybrid/reranker.js";
import { queryGraphRAG } from "./engine/hybrid/graph-rag.js";
import { RelationLexiconStore, type RelationLexiconHit, type RelationLexiconTermInput } from "./engine/hybrid/relation-lexicon-store.js";
import { TianwangNeo4jMemoryStore } from "./engine/hybrid/neo4j-memory-store.js";

export type TianwangRetrievalChunkStore = Pick<
  TianwangChunkStore,
  "collectionChunks" | "completeCollectionEmbeddings" | "repairChapterChunks" | "replaceChapterChunks" | "replaceBookChunks" | "upsertChunks" | "deleteChapterChunks" | "chapterChunks" | "stampChapterSha" | "vectorSearch" | "fulltextSearch" | "ensureSchema" | "getChunkGraphNode" | "linkChunkGraph" | "backfillChapterLinks"
>;

import type { TianwangMemoryRetrieval } from "@skoob/engine-contracts";
export type { TianwangMemoryProjectionChunk, TianwangMemoryProjection, TianwangMemoryRetrieval } from "@skoob/engine-contracts";

export interface TianwangRetrievalOverrides {
  readonly chunkStore?: TianwangRetrievalChunkStore;
  readonly memoryStore?: TianwangMemoryRetrieval;
  readonly embedder?: TianwangEmbedder;
  readonly reranker?: TianwangReranker;
}

export interface TianwangCollectionIndexOptions {
  readonly signal?: AbortSignal;
  readonly inferenceSignal?: AbortSignal;
  readonly deferEmbeddings?: boolean;
  readonly shouldDeferEmbeddings?: () => Promise<boolean>;
}

export interface TianwangRetrieval {
  /** 关系词库灌进独立向量索引（版本未变不重灌），返回写入条数。没有 Neo4j 时返回 0。 */
  syncRelationLexicon(terms: readonly RelationLexiconTermInput[], version: string, onProgress?: (done: number, total: number) => void): Promise<number>;
  /** 关系词库近邻：返回最近的已知词、其类别（或 EVENT）、余弦分。 */
  searchRelationLexicon(query: string, limit?: number): Promise<readonly RelationLexiconHit[]>;
  readonly chunkStore: TianwangRetrievalChunkStore | null;
  readonly memory: TianwangMemoryRetrieval | null;
  readonly embedder: TianwangEmbedder;
  readonly reranker: TianwangReranker;
  createRetriever(bookDir: string, indexIO?: TianwangIndexIO): TianwangChapterRetriever;
  /** 建检索块的约束与向量/全文索引（幂等，进程内只做一次）。写入与检索前也会自动调用。 */
  ensureSchema(): Promise<void>;
  /** 集合入库(灵感/画像等非书数据,collectionKey 当过滤字段)。 */
  indexCollection(
    collectionKey: string,
    items: ReadonlyArray<{ readonly id: string; readonly title: string; readonly text: string; readonly assetType: string; readonly summary?: string }>,
  ): Promise<void>;
  /**
   * 集合增量入库。
   *
   * 与 `indexCollection` 的区别是**不删旧的**：indexCollection 走
   * replaceBookChunks，每调一次就把该集合整个换掉。拆书要边拆边入
   * （纪事师每批章节收口就写一次），用 indexCollection 会导致后一批
   * 把前一批全冲掉，1440 章拆完只剩最后 10 章在索引里。
   */
  upsertCollection(
    collectionKey: string,
    items: ReadonlyArray<{
      readonly id: string; readonly title: string; readonly text: string;
      readonly assetType: string; readonly summary?: string;
      readonly chapterNumber?: number;
    }>,
    options?: TianwangCollectionIndexOptions,
  ): Promise<void>;
  repairCollections(collectionKeys: readonly string[], options?: TianwangCollectionIndexOptions): Promise<void>;
  /** 集合检索(向量+全文混合)。 */
  searchCollection(
    collectionKey: string,
    query: string,
    limit?: number,
    filters?: Readonly<{ entityKind?: string; agentType?: string; genre?: string }>,
  ): Promise<ReadonlyArray<{
    readonly id: string; readonly score: number; readonly title: string; readonly text: string;
    /** 章节类条目的真实章号（入库时带上的）；非章节条目为 null。 */
    readonly chapterNumber: number | null;
  }>>;
  /** 全库语义检索(不限集合):向量+全文+RRF+重排,命中带 chunk 全文与图谱关联(实体/章节名)。 */
  searchGlobal(
    query: string,
    limit?: number,
    bookIds?: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<{
    readonly id: string;
    readonly score: number;
    readonly title: string;
    readonly text: string;
    readonly summary: string;
    readonly kind: string;
    readonly assetType?: string;
    readonly graphName: string | null;
    /** 命中块关联的图谱节点 elementId(实体优先,章节兜底);无关联为 null。 */
    readonly graphNodeId: string | null;
    readonly graphNodeLabels: ReadonlyArray<string>;
  }>>;
  close(): Promise<void>;
}

export function createTianwangRetrieval(
  environment: Readonly<Record<string, string | undefined>>,
  overrides?: TianwangRetrievalOverrides,
): TianwangRetrieval {
  const uri = environment.SKOOB_NEO4J_URI?.trim();
  const username = environment.SKOOB_NEO4J_USER?.trim();
  const password = environment.SKOOB_NEO4J_PASSWORD?.trim();
  const database = environment.SKOOB_NEO4J_DATABASE?.trim();
  let driver: Driver | null = null;
  if (uri && username && password) {
    driver = neo4j.driver(uri, neo4j.auth.basic(username, password));
  }
  const chunkStore = overrides?.chunkStore ?? (driver ? new TianwangChunkStore({
      driver,
      ...(database ? { database } : {}),
    }) : null);
  const embedder = overrides?.embedder ?? createEmbedderFromEnvironment(environment);
  const reranker = overrides?.reranker ?? createTianwangReranker();
  const lexicon = driver && !overrides?.chunkStore ? new RelationLexiconStore({ driver, embedder, ...(database ? { database } : {}) }) : null;
  const memory = overrides?.memoryStore ?? (driver ? new TianwangNeo4jMemoryStore({ driver, embedder, reranker, ...(database ? { database } : {}) }) : null);
  /*
   * 检索块的约束、向量索引、全文索引，进程内建一次（幂等，已存在就跳过）。
   *
   * 以前只有写书的索引工作流会建。拆书边拆边往集合里写块，线上攒了两万多块，
   * 却从没建过索引——混合检索一查就报「没有 tianwang_chunk_fulltext」，
   * 知识库问答的原文佐证、拆书时的检索、母本查询工具全都失效。
   */
  let schemaReady: Promise<void> | null = null;
  const ensureChunkSchema = async (): Promise<void> => {
    if (!chunkStore) return;
    schemaReady ??= chunkStore.ensureSchema(embedder.dimensions).catch((error: unknown) => {
      schemaReady = null;
      throw error;
    });
    await schemaReady;
  };
  async function embedPending(collectionKey: string, chunks: readonly TianwangChunkInput[], request?: TianwangCollectionIndexOptions): Promise<void> {
    for (let offset = 0; offset < chunks.length; offset += TIANWANG_OPENAI_EMBEDDING_BATCH_SIZE) {
      request?.signal?.throwIfAborted();
      if (request?.deferEmbeddings || request?.inferenceSignal?.aborted || await request?.shouldDeferEmbeddings?.()) return;
      const signal = request?.inferenceSignal ?? request?.signal;
      const batch = chunks.slice(offset, offset + TIANWANG_OPENAI_EMBEDDING_BATCH_SIZE);
      const vectors = await embedder.embed(batch.map(chunk => chunk.text), { signal });
      await chunkStore!.completeCollectionEmbeddings(collectionKey, batch.map((chunk, index) => ({ ...chunk, embedding: vectors[index]! })), embedder.runtime?.mode !== "hash");
    }
  }
  return {
    chunkStore,
    memory,
    embedder,
    ensureSchema: ensureChunkSchema,
    reranker,
    async syncRelationLexicon(terms, version, onProgress) {
      return lexicon ? lexicon.sync(terms, version, onProgress) : 0;
    },
    async searchRelationLexicon(query, limit = 5) {
      return lexicon ? lexicon.search(query, limit) : [];
    },
    /**
     * @param indexIO 注入的读写后端。母本走对象存储（存和查同一处），
     *                写书那条路不传，仍读本机 books/<id>/。
     */
    createRetriever(bookDir, indexIO) {
      if (!chunkStore) throw new Error("Tianwang hybrid retrieval requires SKOOB_NEO4J_* configuration.");
      return new TianwangHybridRetriever({ bookDir, chunkStore, embedder, reranker, ...(indexIO ? { indexIO } : {}) });
    },
    // 集合入库:灵感/画像等非书数据(collectionKey 当 bookId 过滤字段),复用
    // TianwangChunkStore 的向量+全文基建——不造新检索服务。
    async indexCollection(
      collectionKey: string,
      items: ReadonlyArray<{ readonly id: string; readonly title: string; readonly text: string; readonly assetType: string; readonly summary?: string }>,
    ): Promise<void> {
      if (!chunkStore) throw new Error("Tianwang hybrid retrieval requires SKOOB_NEO4J_* configuration.");
      await ensureChunkSchema();
      if (items.length === 0) return;
      const texts = items.map((item) => item.text);
      const embeddings = await embedder.embed(texts);
      const chunks: ReadonlyArray<TianwangChunkInput> = items.map((item, index) => ({
        id: item.id,
        chapterNumber: 0,
        chunkIndex: 0,
        title: item.title,
        text: item.text,
        chapterSha256: `collection:${item.id}`,
        embedding: embeddings[index],
        kind: "asset",
        assetType: item.assetType,
        summary: item.summary ?? item.text.slice(0, 200),
      }));
      await chunkStore.replaceBookChunks(collectionKey, `collection-rev-${Date.now()}`, chunks as unknown as never);
    },
    // 集合增量入库:按 id MERGE,不动同集合里已有的其他条目。
    // 拆书边拆边入索引靠这条——用 indexCollection 会被后一批冲掉。
    async upsertCollection(collectionKey, items, request): Promise<void> {
      if (!chunkStore) throw new Error("Tianwang hybrid retrieval requires SKOOB_NEO4J_* configuration.");
      await ensureChunkSchema();
      if (!items.length) return;
      request?.signal?.throwIfAborted();
      const previous = new Map((await chunkStore.collectionChunks([collectionKey], items.map(item => item.id))).map(chunk => [chunk.id, chunk]));
      const chunks: TianwangChunkInput[] = items.map(item => {
        const fingerprint = createHash("sha256").update(JSON.stringify([environment.SKOOB_EMBEDDING_BASE_URL ?? "local", embedder.modelId, embedder.dimensions, item.text])).digest("hex");
        const saved = previous.get(item.id);
        const reusable = saved?.embeddingFingerprint === fingerprint && saved.embedding.length === embedder.dimensions && !saved.embeddingPending;
        return { id: item.id, chapterNumber: item.chapterNumber ?? 0, chunkIndex: 0, title: item.title, text: item.text,
          chapterSha256: `collection:${item.id}`, kind: "asset", assetType: item.assetType, summary: item.summary ?? item.text.slice(0, 200),
          embedding: reusable ? saved.embedding : [], embeddingFingerprint: fingerprint, embeddingPending: !reusable };
      });
      // Persist the missing work before inference; each completed batch survives a later failure.
      await chunkStore.upsertChunks(collectionKey, chunks);
      await embedPending(collectionKey, chunks.filter(chunk => chunk.embeddingPending), request);
    },
    async repairCollections(collectionKeys, request) {
      if (!chunkStore || !collectionKeys.length) return;
      await ensureChunkSchema();
      const pending = await chunkStore.collectionChunks(collectionKeys);
      for (const key of collectionKeys) {
        if (request?.deferEmbeddings || request?.inferenceSignal?.aborted || await request?.shouldDeferEmbeddings?.()) return;
        const chunks = pending.filter(chunk => chunk.bookId === key);
        if (chunks.length) await this.upsertCollection(key, chunks.map(chunk => ({ ...chunk, assetType: chunk.assetType ?? "asset" })), request);
      }
    },
    // 集合检索:向量 + 全文混合(RRF 简单融合),支持按分类标签过滤(entityKind/agentType/genre)。
    async searchCollection(
      collectionKey: string,
      query: string,
      limit = 8,
      filters: Readonly<{ entityKind?: string; agentType?: string; genre?: string }> = {},
    ): Promise<ReadonlyArray<{
      readonly id: string; readonly score: number;
      readonly title: string; readonly text: string;
      readonly chapterNumber: number | null;
    }>> {
      if (!chunkStore) return [];
      await ensureChunkSchema();
      // 底座统一:集合检索(灵感/画像)复用 queryGraphRAG(向量+全文+RRF+重排),
      // 不再另造检索——collectionKey 当 bookId 过滤字段,分类标签透传。
      const hits = await queryGraphRAG(
        { chunkStore, embedder, reranker },
        { bookId: collectionKey, query, topK: limit, filters },
      );
      /*
       * **带上 title/text**，和下面的 searchGlobal 一致。
       *
       * 这里原来只返回 `{id, score}`，正文在 `hit.chunk.text` 里躺着却被丢掉。
       * 后果在知识库问答上：kb-qa 的设计是「结构化取数为主路，RAG 补原文佐证」，
       * 而佐证这一路拿到的 text 永远是空串，`push("原文", …, hit.text, …)`
       * 推进去的是一条没有内容的引用——检索跑了、向量算了、结果扔了。
       */
      return hits.map((hit) => ({
        id: hit.chunk.id,
        score: hit.score,
        title: hit.chunk.title ?? "",
        text: hit.chunk.text,
        chapterNumber: typeof hit.chunk.chapterNumber === "number" && hit.chunk.chapterNumber > 0 ? hit.chunk.chapterNumber : null,
      }));
    },
    // 全库语义检索:bookId 留空 = 跨所有集合/书,复用同一召回底座(向量+全文+RRF+重排)。
    // 全库图谱搜索入口(天王引擎「全库图谱」Tab)用。
    async searchGlobal(query, limit = 8, bookIds) {
      if (!chunkStore) return [];
      await ensureChunkSchema();
      // One query vector is independent of collection permissions, including its failure fallback.
      let vector: Promise<number[][]> | undefined;
      const queryEmbedder: TianwangEmbedder = { modelId: embedder.modelId, dimensions: embedder.dimensions,
        embed: texts => vector ??= embedder.embed(texts) };
      const hits = bookIds
        ? (await Promise.all(bookIds.map(bookId => queryGraphRAG({ chunkStore, embedder: queryEmbedder, reranker }, { bookId, query, topK: limit })))).flat().sort((a, b) => b.score - a.score).slice(0, limit)
        : await queryGraphRAG({ chunkStore, embedder, reranker }, { query, topK: limit });
      return hits.map((hit) => ({
        id: hit.chunk.id,
        score: hit.score,
        title: hit.chunk.title ?? "",
        text: hit.chunk.text,
        summary: hit.chunk.summary ?? "",
        kind: hit.chunk.kind ?? "chapter",
        ...(hit.chunk.assetType ? { assetType: hit.chunk.assetType } : {}),
        graphName: hit.graph?.entity?.name ?? hit.graph?.chapter?.title ?? null,
        graphNodeId: hit.graph?.entity?.elementId ?? hit.graph?.chapter?.elementId ?? null,
        graphNodeLabels: hit.graph?.entity ? ["Entity"] : hit.graph?.chapter ? ["Chapter"] : [],
      }));
    },
    async close() {
      await driver?.close();
    },
  };
}

const DEFAULT_EMBEDDING_DIMENSIONS = 1024;

function createEmbedderFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): TianwangEmbedder {
  const baseUrl = environment.SKOOB_EMBEDDING_BASE_URL?.trim();
  if (!baseUrl) return createTianwangEmbedder();
  const model = environment.SKOOB_EMBEDDING_MODEL?.trim();
  if (!model) throw new Error("SKOOB_EMBEDDING_MODEL is required when SKOOB_EMBEDDING_BASE_URL is set.");
  const rawDimensions = environment.SKOOB_EMBEDDING_DIMENSIONS?.trim();
  const dimensions = rawDimensions === undefined || rawDimensions === ""
    ? DEFAULT_EMBEDDING_DIMENSIONS
    : Number(rawDimensions);
  if (!Number.isInteger(dimensions) || dimensions < 1) {
    throw new Error(`SKOOB_EMBEDDING_DIMENSIONS must be a positive integer, received ${rawDimensions}.`);
  }
  const apiKey = environment.SKOOB_EMBEDDING_API_KEY?.trim();
  return createOpenAiCompatibleEmbedder({
    baseUrl,
    model,
    dimensions,
    ...(apiKey ? { apiKey } : {}),
  });
}
