import { createHash } from "node:crypto";
import {
  TianwangIndexVolumeSchema,
  TianwangNovelIndexChapterSchema,
  TianwangNovelIndexSchema,
} from "@skoob/engine-contracts";

// Novel Index 落盘契约的单一来源在 @skoob/engine-contracts;此处 re-export
// 保持既有导入路径(@skoob/tianwang)不变。
export {
  TianwangIndexVolumeSchema,
  TianwangNovelIndexChapterSchema,
  TianwangNovelIndexSchema,
} from "@skoob/engine-contracts";
export type {
  TianwangIndexBranch,
  TianwangIndexVolume,
  TianwangNovelIndex,
  TianwangNovelIndexChapter,
} from "@skoob/engine-contracts";

import type {
  TianwangIndexBranch,
  TianwangIndexVolume,
  TianwangNovelIndex,
  TianwangNovelIndexChapter,
} from "@skoob/engine-contracts";

export interface NovelSourcePage {
  readonly page: number;
  readonly kind: "front-matter" | "chapter";
  readonly chapterNumber: number | null;
  readonly title: string;
  readonly sourcePath: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly content: string;
}


const SUMMARY_LENGTH = 200;

export function createTianwangNovelIndex(input: {
  readonly bookId: string;
  readonly title: string;
  readonly pages: ReadonlyArray<NovelSourcePage>;
  readonly builtAt?: string;
  readonly volumes?: ReadonlyArray<TianwangIndexVolume>;
}): TianwangNovelIndex {
  const chapterPages = input.pages.filter((page) => page.kind === "chapter");
  if (chapterPages.length === 0) throw new Error("Tianwang novel index requires at least one chapter page.");
  const chapters = chapterPages.map((page) => {
    if (page.chapterNumber === null) throw new Error(`Novel source page ${page.page} has no chapter number.`);
    return {
      id: `chapter-${page.chapterNumber}`,
      kind: "chapter" as const,
      title: page.title,
      summary: page.content.slice(0, SUMMARY_LENGTH),
      chapterNumber: page.chapterNumber,
      page: page.page,
      sourcePath: page.sourcePath,
      startOffset: page.startOffset,
      endOffset: page.endOffset,
      contentSha256: digest(page.content),
    };
  });
  const volumes = TianwangIndexVolumeSchema.array().optional().parse(input.volumes);
  return TianwangNovelIndexSchema.parse({
    schemaVersion: 2,
    bookId: input.bookId,
    title: input.title,
    builtAt: input.builtAt ?? new Date().toISOString(),
    sourceRevision: digest(chapterPages.map((page) => page.content).join("\n")),
    chapters,
    ...(volumes && volumes.length > 0 ? { volumes } : {}),
  });
}

export function flattenTianwangIndexBranches(index: TianwangNovelIndex): TianwangIndexBranch[] {
  const parsed = TianwangNovelIndexSchema.parse(index);
  const volumes = parsed.volumes ?? [];
  if (volumes.length > 0) {
    return volumes.map((volume) => ({
      id: `volume-${volume.number}`,
      kind: "section" as const,
      title: volume.title,
      summary: volume.summary,
      chapterStart: volume.chapterStart,
      chapterEnd: volume.chapterEnd,
      parentId: null,
    }));
  }
  return parsed.chapters.map((chapter) => ({
    id: chapter.id,
    kind: "section" as const,
    title: chapter.title,
    summary: chapter.summary,
    chapterStart: chapter.chapterNumber,
    chapterEnd: chapter.chapterNumber,
    parentId: null,
  }));
}

export function tianwangIndexBranchForChapter(
  branches: ReadonlyArray<TianwangIndexBranch>,
  chapterNumber: number,
): TianwangIndexBranch | undefined {
  return branches.find((branch) => branch.chapterStart <= chapterNumber && branch.chapterEnd >= chapterNumber);
}

export function tianwangNovelIndexChapter(
  index: TianwangNovelIndex,
  chapterId: string,
): TianwangNovelIndexChapter {
  const chapter = index.chapters.find((candidate) => candidate.id === chapterId);
  if (!chapter) throw new Error(`Tianwang novel index chapter ${chapterId} not found.`);
  return chapter;
}

export function tianwangNovelIndexChaptersInRange(
  index: TianwangNovelIndex,
  chapterStart: number,
  chapterEnd: number,
): TianwangNovelIndexChapter[] {
  return index.chapters.filter((chapter) => (
    chapter.chapterNumber >= chapterStart && chapter.chapterNumber <= chapterEnd
  ));
}

function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
