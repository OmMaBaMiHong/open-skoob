/**
 * 索引绑定摘要 —— 拆书工作流「索引没被换掉」的判据。
 *
 * 回归（2026-08-29）：原来哈希整个索引 JSON，其中含 `builtAt` 构建时间戳。
 * 于是重建一次索引就让所有在跑的工作流失效，哪怕源文一字未改。
 * 实测代价：一个已完成 140 批次的拆书任务因此永久卡死，每次重试都报
 * 「索引摘要漂移」，几小时模型开销作废。
 *
 * 绑定必须落在**决定分析结果的内容**上：书、源文修订、每章的定位与内容指纹。
 */
import { describe, it, expect } from "vitest";
import { novelIndexBindingDigest } from "../tianwang/index-binding.js";
import type { TianwangNovelIndex } from "../tianwang/novel-index.js";

const CHAPTER = {
  id: "ch-0001",
  kind: "chapter" as const,
  title: "第一章 入门",
  summary: "少年拜入魔门。",
  chapterNumber: 1,
  page: 1,
  sourcePath: "source/book.txt",
  startOffset: 0,
  endOffset: 5_000,
  contentSha256: "a".repeat(64),
};

const INDEX = {
  schemaVersion: 2,
  bookId: "gou-zai-chu-sheng-mo-men",
  title: "苟在初圣魔门当人材",
  builtAt: "2026-08-29T06:00:53.503Z",
  sourceRevision: "b".repeat(64),
  chapters: [CHAPTER, { ...CHAPTER, id: "ch-0002", chapterNumber: 2, startOffset: 5_000, endOffset: 9_000 }],
} as unknown as TianwangNovelIndex;

/** 改一个字段，返回新索引。 */
function withIndex(patch: Record<string, unknown>): TianwangNovelIndex {
  return { ...INDEX, ...patch } as unknown as TianwangNovelIndex;
}
function withChapter(i: number, patch: Record<string, unknown>): TianwangNovelIndex {
  const chapters = INDEX.chapters.map((c, n) => (n === i ? { ...c, ...patch } : c));
  return { ...INDEX, chapters } as unknown as TianwangNovelIndex;
}

describe("novelIndexBindingDigest", () => {
  it("builtAt 变了摘要不变 —— 重建索引不该杀死在跑的工作流", () => {
    expect(novelIndexBindingDigest(withIndex({ builtAt: "2027-01-01T00:00:00.000Z" })))
      .toBe(novelIndexBindingDigest(INDEX));
  });

  it("同一个索引重复计算稳定", () => {
    expect(novelIndexBindingDigest(INDEX)).toBe(novelIndexBindingDigest(INDEX));
  });

  it("换了源文（sourceRevision 变）→ 摘要变", () => {
    expect(novelIndexBindingDigest(withIndex({ sourceRevision: "c".repeat(64) })))
      .not.toBe(novelIndexBindingDigest(INDEX));
  });

  it("换了书 → 摘要变", () => {
    expect(novelIndexBindingDigest(withIndex({ bookId: "别的书" })))
      .not.toBe(novelIndexBindingDigest(INDEX));
  });

  it("章节偏移移位 → 摘要变（这是必须拦住的：证据会挂错位置）", () => {
    expect(novelIndexBindingDigest(withChapter(0, { startOffset: 100 })))
      .not.toBe(novelIndexBindingDigest(INDEX));
    expect(novelIndexBindingDigest(withChapter(0, { endOffset: 4_000 })))
      .not.toBe(novelIndexBindingDigest(INDEX));
  });

  it("章节正文变了（contentSha256 变）→ 摘要变", () => {
    expect(novelIndexBindingDigest(withChapter(0, { contentSha256: "d".repeat(64) })))
      .not.toBe(novelIndexBindingDigest(INDEX));
  });

  it("源文件路径变了 → 摘要变", () => {
    expect(novelIndexBindingDigest(withChapter(0, { sourcePath: "source/other.txt" })))
      .not.toBe(novelIndexBindingDigest(INDEX));
  });

  it("少了一章 / 多了一章 → 摘要变", () => {
    expect(novelIndexBindingDigest(withIndex({ chapters: [INDEX.chapters[0]] })))
      .not.toBe(novelIndexBindingDigest(INDEX));
  });

  it("章节顺序变了 → 摘要变（分批依赖顺序）", () => {
    expect(novelIndexBindingDigest(withIndex({ chapters: [...INDEX.chapters].reverse() })))
      .not.toBe(novelIndexBindingDigest(INDEX));
  });

  it("章节标题/摘要这类不影响分析定位的元数据 → 摘要不变", () => {
    expect(novelIndexBindingDigest(withChapter(0, { title: "改名了", summary: "换个说法" })))
      .toBe(novelIndexBindingDigest(INDEX));
  });

  it("书名变了 → 摘要不变（不影响证据定位）", () => {
    expect(novelIndexBindingDigest(withIndex({ title: "换个书名" })))
      .toBe(novelIndexBindingDigest(INDEX));
  });
});
