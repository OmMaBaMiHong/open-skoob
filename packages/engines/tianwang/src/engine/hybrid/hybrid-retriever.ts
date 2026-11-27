import { createHash } from "node:crypto";
import type { TianwangEmbedder } from "./embeddings.js";
import { recallGraphChunks } from "./graph-rag.js";
import type { TianwangChunkStore, TianwangScoredChunk } from "./neo4j-chunk-store.js";
import type { TianwangReranker } from "./reranker.js";
import { TianwangNovelIndexStore, type TianwangIndexIO } from "./store.js";

export interface TianwangRetrievalEvidence {
  readonly nodeId: string;
  readonly sourcePath: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly contentSha256: string;
  readonly text: string;
  readonly reason: string;
}

export interface TianwangRetrievalResult {
  readonly status: "ok" | "stale";
  readonly evidence: ReadonlyArray<TianwangRetrievalEvidence>;
  readonly staleNodeIds: ReadonlyArray<string>;
  readonly searchedDepth: number;
}

export interface TianwangChapterRetriever {
  retrieve(input: { readonly query: string; readonly task: string; readonly maxEvidence: number; readonly beforeChapter?: number }): Promise<TianwangRetrievalResult>;
}

type ChunkSearch = Pick<TianwangChunkStore, "vectorSearch" | "fulltextSearch">;

export class TianwangHybridRetriever implements TianwangChapterRetriever {
  private readonly store: TianwangNovelIndexStore;
  private readonly chunkStore: ChunkSearch;
  private readonly embedder: TianwangEmbedder;
  private readonly reranker: TianwangReranker;
  private readonly vectorTopK: number;
  private readonly fulltextTopK: number;
  private readonly rerankCandidates: number;

  constructor(options: {
    readonly bookDir: string;
    /** 注入的读写后端：母本走对象存储，写书那条路不传（用本机文件）。 */
    readonly indexIO?: TianwangIndexIO;
    readonly chunkStore: ChunkSearch;
    readonly embedder: TianwangEmbedder;
    readonly reranker: TianwangReranker;
    readonly vectorTopK?: number;
    readonly fulltextTopK?: number;
    readonly rerankCandidates?: number;
  }) {
    this.store = new TianwangNovelIndexStore(options.bookDir, options.indexIO);
    this.chunkStore = options.chunkStore;
    this.embedder = options.embedder;
    this.reranker = options.reranker;
    this.vectorTopK = options.vectorTopK ?? 24;
    this.fulltextTopK = options.fulltextTopK ?? 24;
    this.rerankCandidates = options.rerankCandidates ?? 12;
  }

  async retrieve(input: {
    readonly query: string;
    readonly task: string;
    readonly maxEvidence: number;
    readonly beforeChapter?: number;
  }): Promise<TianwangRetrievalResult> {
    if (!Number.isInteger(input.maxEvidence) || input.maxEvidence < 1) {
      throw new Error("Tianwang retrieval maxEvidence must be a positive integer.");
    }
    if (input.beforeChapter !== undefined && (!Number.isSafeInteger(input.beforeChapter) || input.beforeChapter < 1)) {
      throw new Error("Tianwang retrieval beforeChapter must be a positive integer.");
    }
    const index = await this.store.load();
    const text = [input.query, input.task].filter((value) => value.trim()).join(" | ");
    // 底座唯一召回(recallGraphChunks):向量+全文+RRF+重排,与 queryGraphRAG 同源。
    const ranked = await recallGraphChunks(
      { chunkStore: this.chunkStore, embedder: this.embedder, reranker: this.reranker },
      { bookId: index.bookId, text, vectorTopK: this.vectorTopK, fulltextTopK: this.fulltextTopK, rerankCandidates: this.rerankCandidates,
        beforeChapter: input.beforeChapter },
    );

    const chapters = new Map<number, { chapter: (typeof index.chapters)[number]; hit: TianwangScoredChunk }>();
    for (const { hit } of ranked) {
      const chapter = index.chapters.find((candidate) => candidate.chapterNumber === hit.chapterNumber);
      if (chapter && !chapters.has(chapter.chapterNumber)) chapters.set(chapter.chapterNumber, { chapter, hit });
      if (chapters.size >= input.maxEvidence) break;
    }
    const evidence: TianwangRetrievalEvidence[] = [];
    const staleNodeIds: string[] = [];
    for (const { chapter, hit } of chapters.values()) {
      const source = await this.store.readSource(chapter.sourcePath);
      const chapterText = source.slice(chapter.startOffset, chapter.endOffset);
      // Staleness is checked against both recorded digests: the chunk's
      // chapterSha256 (what neo4j embedded/retrieved) and the index chapter's
      // contentSha256 (what the v2 index recorded). If the source file
      // drifted from either, the retrieved chunk text no longer matches the
      // evidence text, so the chapter goes to staleNodeIds.
      const currentDigest = digest(chapterText);
      if (currentDigest !== hit.chapterSha256 || currentDigest !== chapter.contentSha256) {
        staleNodeIds.push(chapter.id);
        continue;
      }
      evidence.push({
        nodeId: chapter.id,
        sourcePath: chapter.sourcePath,
        startOffset: chapter.startOffset,
        endOffset: chapter.endOffset,
        contentSha256: chapter.contentSha256,
        text: chapterText,
        reason: "hybrid retrieval (vector + fulltext + rerank)",
      });
    }
    return {
      status: staleNodeIds.length > 0 ? "stale" : "ok",
      evidence,
      staleNodeIds,
      searchedDepth: ranked.length,
    };
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
