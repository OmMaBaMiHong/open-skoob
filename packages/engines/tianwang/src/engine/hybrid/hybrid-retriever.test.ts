import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TianwangEmbedder } from "./embeddings.js";
import { TianwangHybridRetriever } from "./hybrid-retriever.js";
import { createTianwangNovelIndex, type NovelSourcePage } from "./model.js";
import type { TianwangChunkStore, TianwangScoredChunk } from "./neo4j-chunk-store.js";
import type { TianwangReranker } from "./reranker.js";
import { TianwangNovelIndexStore } from "./store.js";

const content = "风云".repeat(150);
const pages: NovelSourcePage[] = [
  { page: 1, kind: "chapter", chapterNumber: 1, title: "一", sourcePath: "chapters/0001.md", startOffset: 0, endOffset: content.length, content },
];

let bookDir: string;
beforeEach(async () => {
  bookDir = await mkdtemp(join(tmpdir(), "tianwang-retriever-"));
  await mkdir(join(bookDir, "chapters"), { recursive: true });
  await writeFile(join(bookDir, "chapters", "0001.md"), content, "utf-8");
  const index = createTianwangNovelIndex({ bookId: "book-1", title: "书", pages });
  await new TianwangNovelIndexStore(bookDir).save(index);
});
afterEach(async () => { vi.restoreAllMocks(); await rm(bookDir, { recursive: true, force: true }); });

function fakeDeps(hits: TianwangScoredChunk[]): {
  chunkStore: Pick<TianwangChunkStore, "vectorSearch" | "fulltextSearch">;
  embedder: TianwangEmbedder;
  reranker: TianwangReranker;
} {
  return {
    chunkStore: {
      vectorSearch: async () => hits,
      fulltextSearch: async () => hits,
    },
    embedder: { modelId: "fake", dimensions: 4, embed: async () => [[0, 0, 0, 0]] },
    reranker: { modelId: "fake", rerank: async (_query: string, texts: ReadonlyArray<string>) => texts.map((_, index) => -index) },
  };
}

describe("TianwangHybridRetriever", () => {
  it("excludes current and future chapters before reranking and source reads, filling the limit with prior chapters", async () => {
    const scopedPages: NovelSourcePage[] = [1, 2, 3, 4].map(chapterNumber => ({
      page: chapterNumber, kind: "chapter", chapterNumber, title: `第${chapterNumber}章`,
      sourcePath: `chapters/000${chapterNumber}.md`, startOffset: 0, endOffset: content.length, content,
    }));
    await new TianwangNovelIndexStore(bookDir).save(createTianwangNovelIndex({ bookId: "book-1", title: "书", pages: scopedPages }));
    await writeFile(join(bookDir, "chapters", "0002.md"), content, "utf-8");
    // Current/future source files intentionally do not exist: neither may be read.
    const readSource = vi.spyOn(TianwangNovelIndexStore.prototype, "readSource");
    const sha = createHash("sha256").update(content).digest("hex");
    const deps = fakeDeps([4, 3, 2, 1].map(chapterNumber => ({
      id: `book-1:${chapterNumber}:0`, chapterNumber, chunkIndex: 0, title: "章",
      text: `片段${chapterNumber}`, chapterSha256: sha, score: 1,
    })));
    const rerank = vi.spyOn(deps.reranker, "rerank");
    const retriever = new TianwangHybridRetriever({ bookDir, ...deps, rerankCandidates: 2 });
    const result = await retriever.retrieve({ query: "风云", task: "", maxEvidence: 2, beforeChapter: 3 });
    expect(result.status).toBe("ok");
    expect(result.evidence.map(entry => entry.nodeId)).toEqual(["chapter-2", "chapter-1"]);
    expect(rerank).toHaveBeenCalledWith("风云", ["片段2", "片段1"]);
    expect(readSource.mock.calls.map(([path]) => path)).toEqual(["chapters/0002.md", "chapters/0001.md"]);
  });

  it("returns no chapter evidence or source reads before chapter one", async () => {
    const readSource = vi.spyOn(TianwangNovelIndexStore.prototype, "readSource");
    const retriever = new TianwangHybridRetriever({ bookDir, ...fakeDeps([
      { id: "book-1:1:0", chapterNumber: 1, chunkIndex: 0, title: "一", text: "未来", chapterSha256: "0".repeat(64), score: 1 },
    ]) });
    const result = await retriever.retrieve({ query: "风云", task: "", maxEvidence: 3, beforeChapter: 1 });
    expect(result).toMatchObject({ status: "ok", evidence: [], staleNodeIds: [] });
    expect(readSource).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])("rejects invalid beforeChapter %s before loading sources", async beforeChapter => {
    const load = vi.spyOn(TianwangNovelIndexStore.prototype, "load");
    const retriever = new TianwangHybridRetriever({ bookDir, ...fakeDeps([]) });
    await expect(retriever.retrieve({ query: "x", task: "", maxEvidence: 2, beforeChapter })).rejects.toThrow(/beforeChapter.*positive integer/u);
    expect(load).not.toHaveBeenCalled();
  });

  it("returns chapter-level evidence with sha256 verification", async () => {
    const sha = createHash("sha256").update(content).digest("hex");
    const retriever = new TianwangHybridRetriever({ bookDir, ...fakeDeps([
      { id: "book-1:1:0", chapterNumber: 1, chunkIndex: 0, title: "一", text: "片段", chapterSha256: sha, score: 1 },
    ]) });
    const result = await retriever.retrieve({ query: "风云", task: "", maxEvidence: 3 });
    expect(result.status).toBe("ok");
    expect(result.evidence).toHaveLength(1);
    expect(result.evidence[0]).toMatchObject({ nodeId: "chapter-1", text: content, contentSha256: sha });
  });

  it("flags stale chapters when source drifted", async () => {
    const retriever = new TianwangHybridRetriever({ bookDir, ...fakeDeps([
      { id: "book-1:1:0", chapterNumber: 1, chunkIndex: 0, title: "一", text: "片段", chapterSha256: "0".repeat(64), score: 1 },
    ]) });
    const result = await retriever.retrieve({ query: "风云", task: "", maxEvidence: 3 });
    expect(result.status).toBe("stale");
    expect(result.staleNodeIds).toEqual(["chapter-1"]);
    expect(result.evidence).toEqual([]);
  });

  it("validates maxEvidence", async () => {
    const retriever = new TianwangHybridRetriever({ bookDir, ...fakeDeps([]) });
    await expect(retriever.retrieve({ query: "x", task: "", maxEvidence: 0 })).rejects.toThrow(/positive integer/u);
  });
});
