/**
 * 天王小说索引(Novel Index)落盘数据契约。
 *
 * 这是 books/ 目录下 index.json 的格式定义,属于开放的客户端数据契约
 * (本地实现与远端 API 的响应体共用)。Schema 定义以本包为单一来源,
 * @skoob/tianwang 从此处 re-export,禁止再写第二份。
 */
import { z } from "zod";

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);

export const TianwangNovelIndexChapterSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("chapter"),
  title: z.string().min(1),
  summary: z.string(),
  chapterNumber: z.number().int().positive(),
  page: z.number().int().positive(),
  sourcePath: z.string().min(1),
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().positive(),
  contentSha256: Sha256Schema,
}).strict().refine((chapter) => chapter.endOffset > chapter.startOffset, {
  message: "Tianwang chapter endOffset must exceed startOffset.",
});

export const TianwangIndexVolumeSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().min(1),
  summary: z.string(),
  chapterStart: z.number().int().positive(),
  chapterEnd: z.number().int().positive(),
}).strict().refine((volume) => volume.chapterEnd >= volume.chapterStart, {
  message: "Tianwang index volume chapterEnd must not precede chapterStart.",
});

export const TianwangNovelIndexSchema = z.object({
  schemaVersion: z.literal(2),
  bookId: z.string().min(1),
  title: z.string().min(1),
  builtAt: z.string().datetime(),
  sourceRevision: Sha256Schema,
  chapters: z.array(TianwangNovelIndexChapterSchema).min(1),
  volumes: z.array(TianwangIndexVolumeSchema).optional(),
}).strict().superRefine((index, context) => {
  const ids = new Set<string>();
  const numbers = new Set<number>();
  for (const chapter of index.chapters) {
    if (ids.has(chapter.id)) context.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate chapter id ${chapter.id}.` });
    if (numbers.has(chapter.chapterNumber)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate chapter number ${chapter.chapterNumber}.` });
    }
    ids.add(chapter.id);
    numbers.add(chapter.chapterNumber);
  }
  const volumeNumbers = new Set<number>();
  for (const volume of index.volumes ?? []) {
    if (volumeNumbers.has(volume.number)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate index volume number ${volume.number}.` });
    }
    volumeNumbers.add(volume.number);
  }
});

export type TianwangNovelIndex = z.infer<typeof TianwangNovelIndexSchema>;
export type TianwangNovelIndexChapter = z.infer<typeof TianwangNovelIndexChapterSchema>;
export type TianwangIndexVolume = z.infer<typeof TianwangIndexVolumeSchema>;

/** 索引树分支(卷/章节分组,由引擎从 volumes 或 chapters 派生)。 */
export interface TianwangIndexBranch {
  readonly id: string;
  readonly kind: "section";
  readonly title: string;
  readonly summary: string;
  readonly chapterStart: number;
  readonly chapterEnd: number;
  readonly parentId: string | null;
}
