import { z } from "zod";
import { defaultChapterLength } from "../utils/length-metrics.js";

export const PlatformSchema = z.enum(["tomato", "feilu", "qidian", "other"]);
export type Platform = z.infer<typeof PlatformSchema>;

export function normalizePlatformId(platform: unknown): Platform | undefined {
  if (typeof platform !== "string") {
    return undefined;
  }

  const raw = platform.trim();
  if (!raw) {
    return undefined;
  }

  const lowered = raw.toLowerCase();
  const compact = lowered.replace(/[\s_-]+/g, "");

  if (compact === "tomato" || compact === "fanqie" || compact === "fanqienovel" || raw.includes("番茄")) {
    return "tomato";
  }
  if (compact === "qidian" || compact === "qidianzhongwenwang" || raw.includes("起点")) {
    return "qidian";
  }
  if (compact === "feilu" || raw.includes("飞卢")) {
    return "feilu";
  }
  if (compact === "other" || compact === "others" || raw.includes("其他") || raw.includes("其它")) {
    return "other";
  }

  return "other";
}

export function normalizePlatformOrOther(platform: unknown): Platform {
  return normalizePlatformId(platform) ?? "other";
}

export const GenreSchema = z.string().min(1);
export type Genre = z.infer<typeof GenreSchema>;

/**
 * 技法风格（开书前置定死，与拆书风格分析字段统一）。
 * 写书：开书时按流派定死写进 book.json；拆书：从母本提取。
 */
export const BookStyleSchema = z.object({
  perspective: z.string().min(1),
  narrativeDistance: z.string().min(1),
  proseRhythm: z.string().min(1),
  dialoguePattern: z.string().min(1),
  suspensePattern: z.string().min(1),
}).strict();
export type BookStyle = z.infer<typeof BookStyleSchema>;

/** 通用网文默认风格（流派未覆盖时兜底；具体流派可覆盖）。 */
export function defaultBookStyle(_genre: string): BookStyle {
  return {
    perspective: "第三人称限知",
    narrativeDistance: "贴身特写",
    proseRhythm: "短句快切",
    dialoguePattern: "潜台词多",
    suspensePattern: "章末钩子",
  };
}

export const BookStatusSchema = z.enum([
  "incubating",
  "outlining",
  "active",
  "paused",
  "completed",
  "dropped",
]);
export type BookStatus = z.infer<typeof BookStatusSchema>;

export const FanficModeSchema = z.enum(["canon", "au", "ooc", "cp"]);
export type FanficMode = z.infer<typeof FanficModeSchema>;

export const BookConfigSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  platform: PlatformSchema,
  genre: GenreSchema,
  status: BookStatusSchema,
  targetChapters: z.number().int().min(1).default(200),
  chapterWordCount: z.number().int().min(1000).default(defaultChapterLength()),
  language: z.enum(["zh", "en"]).optional(),
  /** 技法风格（开书前置定死；缺省按流派默认）。 */
  style: BookStyleSchema.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  parentBookId: z.string().optional(),
  /** 作者选定的生产资料图谱，按需读取，不复制原书数据。 */
  referenceBookIds: z.array(z.string().min(1)).optional(),
  fanficMode: FanficModeSchema.optional(),
  /** 天衍建图 graphId(流水线完成后持久化;前端 SSE 禁用时从书配置读取)。 */
  tianyanGraphId: z.string().optional(),
  /** P0-9:剧情方向(建书随机/用户选定,推演/大纲按此)。 */
  storyDirection: z.string().optional(),
  writing: z.object({
    reviewMode: z.enum(["auto", "manual"]).optional(),
    revisionGate: z.enum(["strict", "lenient", "always"]).optional(),
  }).optional(),
});

export type BookConfig = z.infer<typeof BookConfigSchema>;

export type ChapterReviewMode = "auto" | "manual";

/**
 * Resolve the effective chapter review mode for a book:
 * book-level `writing.reviewMode` (book.json) overrides the project-level
 * `writing.reviewMode` (skoob.json); both unset falls back to "auto".
 */
export function resolveChapterReviewMode(
  book: Pick<BookConfig, "writing">,
  projectWriting?: { readonly reviewMode?: ChapterReviewMode },
): ChapterReviewMode {
  return book.writing?.reviewMode ?? projectWriting?.reviewMode ?? "auto";
}

export type RevisionGate = "strict" | "lenient" | "always";

/**
 * Resolve the effective manual-revision gate for a book:
 * book-level `writing.revisionGate` (book.json) overrides the project-level
 * `writing.revisionGate` (skoob.json); both unset falls back to "strict".
 *
 * - "strict": apply only when audit counts do not worsen AND at least one of
 *   blocking/AI-tell improves (historical default behavior).
 * - "lenient": apply whenever audit counts do not worsen (no improvement required).
 * - "always": always apply manual revisions; audit counts are recorded only.
 */
export function resolveRevisionGate(
  book: Pick<BookConfig, "writing">,
  projectWriting?: { readonly revisionGate?: RevisionGate },
): RevisionGate {
  return book.writing?.revisionGate ?? projectWriting?.revisionGate ?? "strict";
}
