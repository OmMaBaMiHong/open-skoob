import { describe, expect, it } from "vitest";
import {
  createTianwangNovelIndex,
  flattenTianwangIndexBranches,
  tianwangIndexBranchForChapter,
  TianwangNovelIndexSchema,
  tianwangNovelIndexChapter,
  tianwangNovelIndexChaptersInRange,
} from "./model.js";

const pages = [
  { page: 1, kind: "chapter" as const, chapterNumber: 1, title: "第一章 起", sourcePath: "chapters/0001-起.md", startOffset: 0, endOffset: 300, content: "甲".repeat(300) },
  { page: 2, kind: "chapter" as const, chapterNumber: 2, title: "第二章 承", sourcePath: "chapters/0002-承.md", startOffset: 0, endOffset: 260, content: "乙".repeat(260) },
];

describe("createTianwangNovelIndex", () => {
  it("builds a schemaVersion-2 index with deterministic chapters", () => {
    const index = createTianwangNovelIndex({ bookId: "book-1", title: "测试书", pages, builtAt: "2026-07-30T00:00:00.000Z" });
    expect(index.schemaVersion).toBe(2);
    expect(index.chapters).toHaveLength(2);
    expect(index.chapters[0]).toMatchObject({ id: "chapter-1", chapterNumber: 1, summary: "甲".repeat(200) });
    expect(index.sourceRevision).toMatch(/^[a-f0-9]{64}$/u);
    expect(() => TianwangNovelIndexSchema.parse(index)).not.toThrow();
  });

  it("rejects front-matter-only input", () => {
    expect(() => createTianwangNovelIndex({
      bookId: "b", title: "t",
      pages: [{ page: 1, kind: "front-matter", chapterNumber: null, title: "序", sourcePath: "chapters/x.md", startOffset: 0, endOffset: 10, content: "0123456789" }],
    })).toThrow();
  });
});

describe("branches", () => {
  it("flattens to one flat branch per chapter and resolves by chapter number", () => {
    const index = createTianwangNovelIndex({ bookId: "book-1", title: "测试书", pages });
    const branches = flattenTianwangIndexBranches(index);
    expect(branches.map((b) => b.id)).toEqual(["chapter-1", "chapter-2"]);
    expect(branches[0]).toMatchObject({ kind: "section", chapterStart: 1, chapterEnd: 1, parentId: null });
    expect(tianwangIndexBranchForChapter(branches, 2)?.id).toBe("chapter-2");
  });
});

describe("chapter lookup", () => {
  it("finds by id and by range", () => {
    const index = createTianwangNovelIndex({ bookId: "book-1", title: "测试书", pages });
    expect(tianwangNovelIndexChapter(index, "chapter-1").title).toBe("第一章 起");
    expect(tianwangNovelIndexChaptersInRange(index, 1, 2)).toHaveLength(2);
    expect(() => tianwangNovelIndexChapter(index, "chapter-9")).toThrow();
  });
});
