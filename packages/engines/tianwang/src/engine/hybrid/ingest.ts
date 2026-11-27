import { join } from "node:path";
import { readTianwangBookSource, type TianwangBookReader } from "./book-source.js";
import { chunkTianwangChapter } from "./chunking.js";
import type { TianwangEmbedder } from "./embeddings.js";
import { createTianwangNovelIndex, type TianwangNovelIndex } from "./model.js";
import type { TianwangChunkInput, TianwangChunkStore } from "./neo4j-chunk-store.js";
import { TianwangNovelIndexStore } from "./store.js";

export async function ingestTianwangNovelIndex(options: {
  readonly bookDir: string;
  /** 书稿读写后端（宿主真相源）。不传则读写本机盘。 */
  readonly io?: TianwangBookReader & { readonly writeFile: (path: string, content: string, encoding: "utf-8") => Promise<void> };
  readonly chunkStore: Pick<TianwangChunkStore, "replaceBookChunks" | "linkChunkGraph">;
  readonly embedder: TianwangEmbedder;
  readonly chunkSize?: number;
  readonly chunkOverlap?: number;
  readonly builtAt?: string;
}): Promise<{ readonly index: TianwangNovelIndex; readonly chunkCount: number }> {
  const source = await readTianwangBookSource(options.bookDir, options.io);
  const index = createTianwangNovelIndex({
    bookId: source.bookId,
    title: source.title,
    pages: source.pages,
    ...(source.volumes.length > 0 ? { volumes: source.volumes } : {}),
    ...(options.builtAt ? { builtAt: options.builtAt } : {}),
  });
  const io = options.io;
  const indexPath = join(options.bookDir, "story", "index", "tianwang-index.v2.json");
  await new TianwangNovelIndexStore(options.bookDir, io ? {
    readIndex: () => io.readFile(indexPath, "utf-8"),
    writeIndex: (json) => io.writeFile(indexPath, json, "utf-8"),
    readSource: (relPath) => io.readFile(join(options.bookDir, relPath), "utf-8"),
  } : undefined).save(index);

  const chapterPages = source.pages.filter((page) => page.kind === "chapter");
  const chunksByPage = chapterPages.map((page) => chunkTianwangChapter({
    chapterNumber: page.chapterNumber as number,
    text: page.content,
    ...(options.chunkSize !== undefined ? { chunkSize: options.chunkSize } : {}),
    ...(options.chunkOverlap !== undefined ? { chunkOverlap: options.chunkOverlap } : {}),
  }));
  const embeddings = await options.embedder.embed(chunksByPage.flat().map((chunk) => chunk.text));
  const chunks: TianwangChunkInput[] = [];
  let cursor = 0;
  for (const [pagePosition, pageChunks] of chunksByPage.entries()) {
    const page = chapterPages[pagePosition]!;
    const chapter = index.chapters.find((candidate) => candidate.chapterNumber === page.chapterNumber);
    if (!chapter) throw new Error(`Tianwang ingest missing chapter ${page.chapterNumber}.`);
    for (const chunk of pageChunks) {
      const embedding = embeddings[cursor];
      if (!embedding) throw new Error("Tianwang ingest embedding count mismatch.");
      cursor += 1;
      chunks.push({
        id: `${index.bookId}:${chunk.chapterNumber}:${chunk.chunkIndex}`,
        chapterNumber: chunk.chapterNumber,
        chunkIndex: chunk.chunkIndex,
        title: chapter.title,
        text: chunk.text,
        chapterSha256: chapter.contentSha256,
        embedding,
      });
    }
  }
  await options.chunkStore.replaceBookChunks(index.bookId, index.sourceRevision, chunks);
  // 图谱硬关联(1.1):整书块 → Chapter 边(拆书/建索引场景 graph_id = bookId)。
  await options.chunkStore.linkChunkGraph(index.bookId, {
    chapterLinks: chunks.map((chunk) => ({ chunkId: chunk.id, chapterNumber: chunk.chapterNumber })),
  });
  return { index, chunkCount: chunks.length };
}
