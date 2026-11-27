import { normalizePlatformOrOther, defaultChapterLength, defaultBookStyle, type BookStyle, type Platform } from "@skoob/core";
export { waitForStudioBookReady } from "../lib/book-ready.js";
export type { StudioBookDetail, WaitForStudioBookReadyOptions } from "../lib/book-ready.js";

/**
 * 这本书是用哪种模式创作的。
 *
 * 这是**书的属性**，不是当前用哪个页面在看它：作品库要按它显示标签，
 * 点进去也要回到当时那条路——以前谁点都进引导模式的工作台，
 * 用剧场建的书打开就变了个样子。
 *
 * `conversation` 是历史键名（展示名叫「剧场」），与前端 CreationMode
 * 和会话里已持久化的值对齐，不要改。
 */
export type BookCreationMode = "guided" | "conversation" | "film";

export const BOOK_CREATION_MODES: ReadonlyArray<BookCreationMode> = ["guided", "conversation", "film"];

/** 认不出来就当引导——它是历史默认，也是唯一一个「什么都能干」的壳。 */
export function normalizeBookCreationMode(value: unknown): BookCreationMode {
  return typeof value === "string" && (BOOK_CREATION_MODES as ReadonlyArray<string>).includes(value)
    ? value as BookCreationMode
    : "guided";
}

export interface StudioCreateBookBody {
  readonly title: string;
  readonly genre: string;
  readonly language?: string;
  readonly platform?: string;
  readonly chapterWordCount?: number;
  readonly targetChapters?: number;
  readonly blurb?: string;
  /** 技法风格（开书前置定死；缺省按流派默认）。 */
  readonly style?: BookStyle;
  /** 创作模式（引导 / 剧场 / 互动影游）。缺省 = 引导。 */
  readonly creationMode?: BookCreationMode;
}

export interface StudioBookConfigDraft {
  readonly id: string;
  readonly title: string;
  readonly platform: Platform;
  readonly genre: string;
  readonly status: "outlining";
  readonly targetChapters: number;
  readonly chapterWordCount: number;
  readonly language?: "zh" | "en";
  readonly style?: BookStyle;
  /** 建这本书时用的模式。老书没有这个字段——见 normalizeBookCreationMode。 */
  readonly creationMode: BookCreationMode;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export function normalizeStudioPlatform(platform?: string): Platform {
  return normalizePlatformOrOther(platform);
}

/** A rejected proposal attempt can precede a successful correction in the same turn. */
export function latestBookIntentReceipt<T extends { tool: string; status: string; details?: unknown }>(tools: readonly T[]): T | undefined {
  return tools.filter(tool => {
    if (tool.tool !== "propose_action" || tool.status !== "completed") return false;
    const details = tool.details as {
      kind?: string; action?: string; createBook?: {title?: string}; actionPayload?: {createBook?: {title?: string}};
    } | undefined;
    const title = (details?.actionPayload?.createBook ?? details?.createBook)?.title;
    return details?.kind === "proposed_action" && details.action === "create_book" && typeof title === "string" && Boolean(title.trim());
  }).at(-1);
}

/** 作者明确填写的篇幅才覆盖已有配置，确认已有骨架与作品设置共用；不注入新书默认值。 */
export function studioBookLengthPatch(body: Pick<StudioCreateBookBody, "targetChapters" | "chapterWordCount">): {
  targetChapters?: number; chapterWordCount?: number;
} {
  return {
    ...(body.targetChapters !== undefined ? { targetChapters: Number(body.targetChapters) } : {}),
    ...(body.chapterWordCount !== undefined ? { chapterWordCount: Number(body.chapterWordCount) } : {}),
  };
}

export function buildStudioBookConfig(body: StudioCreateBookBody, now: string): StudioBookConfigDraft {
  return {
    id: body.title
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 30),
    title: body.title,
    platform: normalizeStudioPlatform(body.platform),
    genre: body.genre,
    status: "outlining",
    targetChapters: body.targetChapters ?? 200,
    chapterWordCount: body.chapterWordCount ?? defaultChapterLength(body.language === "en" ? "en" : "zh"),
    ...(body.language === "en"
      ? { language: "en" as const }
      : body.language === "zh"
        ? { language: "zh" as const }
        : {}),
    style: body.style ?? defaultBookStyle(body.genre),
    creationMode: normalizeBookCreationMode(body.creationMode),
    createdAt: now,
    updatedAt: now,
  };
}
