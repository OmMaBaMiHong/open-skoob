import { parseModelJson } from "../utils/model-json.js";
import { readFile, readdir } from "../state/book-fs.js";
import { join, relative, sep } from "node:path";
import { getBookPersistence } from "../state/book-persistence.js";
import { z } from "zod";
import type { AgentContext } from "../agents/base.js";
import { chatCompletion } from "../llm/provider.js";
import { BookConfigSchema, PlatformSchema } from "../models/book.js";
// 书内文件走门面：底下是 PG + 对象存储，不落本机盘。
import { bookFs } from "../state/book-fs.js";

const ExtractedBookMarketProfileSchema = z.object({
  tags: z.array(z.string().min(1)).max(20),
  audience: z.array(z.string().min(1)).max(10),
  premise: z.string().min(1),
  differentiators: z.array(z.string().min(1)).min(1).max(10),
  recentDirection: z.string().min(1),
}).strict();
export type ExtractedBookMarketProfile = z.infer<typeof ExtractedBookMarketProfileSchema>;

export const BookMarketProfileSchema = ExtractedBookMarketProfileSchema.extend({
  bookId: z.string().min(1),
  title: z.string().min(1),
  platform: PlatformSchema,
  genres: z.array(z.string().min(1)).min(1),
  evidencePaths: z.array(z.string().min(1)).min(2),
}).strict();
export type BookMarketProfile = z.infer<typeof BookMarketProfileSchema>;

export interface BookMarketProfileEvidence {
  readonly sourcePath: string;
  readonly content: string;
}

export interface BookMarketProfileExtractor {
  extract(input: {
    readonly bookId: string;
    readonly title: string;
    readonly genre: string;
    readonly platform: z.infer<typeof PlatformSchema>;
    readonly evidence: ReadonlyArray<BookMarketProfileEvidence>;
    readonly signal?: AbortSignal;
  }): Promise<ExtractedBookMarketProfile>;
}

export type BookMarketProfileLLMExtractorContext = Omit<AgentContext, "signal">;

export class BookMarketProfileLLMExtractor implements BookMarketProfileExtractor {
  private readonly context: BookMarketProfileLLMExtractorContext;

  constructor(context: BookMarketProfileLLMExtractorContext) {
    this.context = context;
  }

  async extract(input: Parameters<BookMarketProfileExtractor["extract"]>[0]): Promise<ExtractedBookMarketProfile> {
    const response = await chatCompletion(this.context.client, this.context.model, [
      {
        role: "system",
        content: [
          "你是小说作品画像提取器。只能依据用户给出的本书落盘证据，不使用模型记忆补充作品事实。",
          "提取题材标签、目标读者、核心前提、差异化机制和最近剧情方向。证据不足的数组可为空，但 premise、differentiators、recentDirection 必须来自证据。",
          "只返回严格 JSON，不增加字段。",
          '{"tags":[],"audience":[],"premise":"...","differentiators":["..."],"recentDirection":"..."}',
        ].join("\n"),
      },
      {
        role: "user",
        content: JSON.stringify({
          bookId: input.bookId,
          title: input.title,
          genre: input.genre,
          platform: input.platform,
          evidence: input.evidence,
        }),
      },
    ], {
      temperature: 0.1,
      signal: input.signal,
    });
    return parseExtractedProfile(response.content);
  }
}

export class BookMarketProfileBuilder {
  private readonly extractor: BookMarketProfileExtractor;

  constructor(extractor: BookMarketProfileExtractor) {
    this.extractor = extractor;
  }

  async build(projectRoot: string, bookId: string, signal?: AbortSignal): Promise<BookMarketProfile> {
    if (!bookId.trim()) throw new Error("Book market profile requires a bookId.");
    const bookDir = join(projectRoot, "books", bookId);
    // 书配置真相在 PG book 表；证据引用也改为指向库里的配置而不是文件。
    const stored = (await getBookPersistence().loadBook(bookId).catch(() => null)) as
      | Record<string, unknown>
      | null;
    if (!stored) throw new Error(`Book ${bookId} not found.`);
    const book = BookConfigSchema.parse(stored);
    if (book.id !== bookId) throw new Error(`Book directory ${bookId} contains config for ${book.id}.`);
    const bookConfigJson = JSON.stringify(stored);
    const evidence: BookMarketProfileEvidence[] = [{ sourcePath: "db:book", content: bookConfigJson }];
    for (const candidate of [
      "story/synopsis.md",
      "story/outline/story_frame.md",
      "story/story_bible.md",
      "story/current_focus.md",
      "story/author_intent.md",
    ]) {
      const content = await readOptional(join(bookDir, ...candidate.split("/")));
      if (content) evidence.push({ sourcePath: candidate, content });
    }
    evidence.push(...await readMarkdownDirectory(bookDir, join(bookDir, "story", "roles"), 12));
    evidence.push(...await readMarkdownDirectory(bookDir, join(bookDir, "chapters"), 3, true));
    if (evidence.length === 1) {
      throw new Error(`Book ${bookId} has no readable story evidence for market analysis.`);
    }
    signal?.throwIfAborted();
    const extracted = ExtractedBookMarketProfileSchema.parse(await this.extractor.extract({
      bookId,
      title: book.title,
      genre: book.genre,
      platform: book.platform,
      evidence,
      ...(signal ? { signal } : {}),
    }));
    return BookMarketProfileSchema.parse({
      bookId,
      title: book.title,
      platform: book.platform,
      genres: [book.genre],
      ...extracted,
      evidencePaths: evidence.map((item) => item.sourcePath),
    });
  }
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    const content = (await readFile(path, "utf-8")).trim();
    return content || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function readMarkdownDirectory(
  bookDir: string,
  directory: string,
  limit: number,
  newestFirst = false,
): Promise<ReadonlyArray<BookMarketProfileEvidence>> {
  let entries;
  try {
    entries = await readdir(directory, { recursive: true, withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const paths = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort((left, right) => newestFirst ? right.localeCompare(left) : left.localeCompare(right))
    .slice(0, limit);
  const evidence: BookMarketProfileEvidence[] = [];
  for (const path of paths) {
    const content = await readOptional(path);
    if (!content) continue;
    evidence.push({ sourcePath: relative(bookDir, path).split(sep).join("/"), content });
  }
  return evidence;
}

function parseExtractedProfile(content: string): ExtractedBookMarketProfile {
  let parsed: unknown;
  try {
    parsed = parseModelJson(content);
  } catch (error) {
    throw new Error(`Book market profile output is not valid JSON: ${String(error)}`);
  }
  const result = ExtractedBookMarketProfileSchema.safeParse(parsed);
  if (!result.success) throw new Error(`Book market profile output failed schema validation: ${result.error.message}`);
  return result.data;
}
