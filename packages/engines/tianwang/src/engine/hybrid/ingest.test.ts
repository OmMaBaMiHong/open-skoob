import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingestTianwangNovelIndex } from "./ingest.js";
import type { TianwangChunkInput, TianwangChunkStore } from "./neo4j-chunk-store.js";
import { TianwangNovelIndexStore } from "./store.js";

let bookDir: string;
beforeEach(async () => {
  bookDir = await mkdtemp(join(tmpdir(), "tianwang-ingest-"));
  await mkdir(join(bookDir, "chapters"), { recursive: true });
  await writeFile(join(bookDir, "book.json"), `${JSON.stringify({ id: "book-1", title: "测试书" })}\n`, "utf-8");
  await writeFile(join(bookDir, "chapters", "index.json"), `${JSON.stringify([{ number: 1, title: "第一章" }])}\n`, "utf-8");
  await writeFile(join(bookDir, "chapters", "0001-第一章.md"), "正文".repeat(50), "utf-8");
});
afterEach(async () => { await rm(bookDir, { recursive: true, force: true }); });

describe("ingestTianwangNovelIndex", () => {
  it("builds the v2 index and writes embedded chunks to the store", async () => {
    const written: Array<{ bookId: string; chunks: TianwangChunkInput[] }> = [];
    const graphLinks: Array<{ graphId: string; chapterCount: number }> = [];
    const chunkStore: Pick<TianwangChunkStore, "replaceBookChunks" | "linkChunkGraph"> = {
      replaceBookChunks: async (bookId: string, _sourceRevision: string, chunks: ReadonlyArray<TianwangChunkInput>) => {
        written.push({ bookId, chunks: [...chunks] });
      },
      linkChunkGraph: async (graphId: string, input: { chapterLinks?: ReadonlyArray<{ chunkId: string; chapterNumber: number }>; entityLinks?: ReadonlyArray<{ chunkId: string; entityName: string; entityType?: string }> }) => {
        graphLinks.push({ graphId, chapterCount: (input.chapterLinks ?? []).length });
        return (input.entityLinks ?? []).length;
      },
    };
    const result = await ingestTianwangNovelIndex({
      bookDir,
      chunkStore,
      embedder: { modelId: "fake", dimensions: 4, embed: async (texts: ReadonlyArray<string>) => texts.map(() => [0, 0, 0, 0]) },
    });
    expect(result.index.chapters).toHaveLength(1);
    expect(result.chunkCount).toBeGreaterThan(0);
    expect(written).toHaveLength(1);
    expect(written[0]!.bookId).toBe("book-1");
    expect(written[0]!.chunks.length).toBe(result.chunkCount);
    expect(written[0]!.chunks[0]).toMatchObject({ id: "book-1:1:0", chapterNumber: 1, chunkIndex: 0, title: "第一章" });
    // 整书 ingest 建 Chapter 边(graph_id = bookId)。
    expect(graphLinks).toHaveLength(1);
    expect(graphLinks[0]!.graphId).toBe("book-1");
    expect(graphLinks[0]!.chapterCount).toBe(result.chunkCount);
    const loaded = await new TianwangNovelIndexStore(bookDir).load();
    expect(loaded.bookId).toBe("book-1");
  });
});
