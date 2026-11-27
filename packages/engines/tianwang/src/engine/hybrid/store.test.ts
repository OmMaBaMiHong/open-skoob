import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTianwangNovelIndex } from "./model.js";
import { TianwangNovelIndexStore } from "./store.js";

let bookDir: string;
beforeEach(async () => { bookDir = await mkdtemp(join(tmpdir(), "tianwang-store-")); });
afterEach(async () => { await rm(bookDir, { recursive: true, force: true }); });

describe("TianwangNovelIndexStore", () => {
  it("saves and loads a v2 index round-trip", async () => {
    const index = createTianwangNovelIndex({
      bookId: "book-1", title: "测试书",
      pages: [{ page: 1, kind: "chapter", chapterNumber: 1, title: "一", sourcePath: "chapters/0001.md", startOffset: 0, endOffset: 20, content: "字".repeat(20) }],
    });
    const store = new TianwangNovelIndexStore(bookDir);
    await store.save(index);
    expect(await store.load()).toEqual(index);
  });

  it("rejects v1 pageindex files with a rebuild hint", async () => {
    const store = new TianwangNovelIndexStore(bookDir);
    await mkdir(join(bookDir, "story", "index"), { recursive: true });
    await writeFile(store.path, `${JSON.stringify({ schemaVersion: 1, bookId: "old" })}\n`, "utf-8");
    await expect(store.load()).rejects.toThrow(/rebuild/iu);
  });

  it("rejects source paths escaping the book", async () => {
    const store = new TianwangNovelIndexStore(bookDir);
    await expect(store.readSource("../outside.md")).rejects.toThrow(/unsafe|escapes/iu);
    await expect(store.readSource("/abs/path.md")).rejects.toThrow(/unsafe|escapes/iu);
  });
});
