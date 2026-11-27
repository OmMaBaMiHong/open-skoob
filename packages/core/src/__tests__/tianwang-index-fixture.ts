import {
  createTianwangNovelIndex,
  TianwangNovelIndexSchema,
  type TianwangNovelIndex,
} from "@skoob/tianwang";

export function tianwangIndexFixture(input: {
  readonly chapters: ReadonlyArray<string>;
  readonly bookId?: string;
  readonly title?: string;
  readonly sourceRevision?: string;
  readonly sourcePaths?: ReadonlyArray<string>;
  readonly chapterTitles?: ReadonlyArray<string>;
}): TianwangNovelIndex {
  const index = createTianwangNovelIndex({
    bookId: input.bookId ?? "book-1",
    title: input.title ?? "雨城录",
    builtAt: "2026-07-28T00:00:00.000Z",
    pages: input.chapters.map((content, position) => ({
      page: position + 1,
      kind: "chapter" as const,
      chapterNumber: position + 1,
      title: input.chapterTitles?.[position] ?? `第${position + 1}章`,
      sourcePath: input.sourcePaths?.[position] ?? `chapters/${position + 1}.md`,
      startOffset: 0,
      endOffset: content.length,
      content,
    })),
  });
  if (input.sourceRevision === undefined || input.sourceRevision === index.sourceRevision) return index;
  return TianwangNovelIndexSchema.parse({ ...index, sourceRevision: input.sourceRevision });
}
