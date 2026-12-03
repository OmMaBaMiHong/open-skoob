import { createHash } from "node:crypto";
import { z } from "zod";
import { GeneralAgentError, readBook, canWriteBook, listChapters, listBookFiles, readBookFile, memoryAllFactsAt, memorySummaries, type BookRow, type ChapterRow } from "@skoob/core/db";

export const BookReviewRequest = z.object({ bookId: z.string().min(1).max(256), chapter: z.number().int().positive(),
  contextFromChapter: z.number().int().positive().optional(), focus: z.string().max(2000).optional() }).strict();
export type BookReviewInput = z.infer<typeof BookReviewRequest>;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const Empty = z.object({}).strict();
const Chapter = z.object({ chapter: z.number().int().positive(), offset: z.number().int().nonnegative().default(0) }).strict();
const Story = z.object({ path: z.string().max(512).optional(), offset: z.number().int().nonnegative().default(0) }).strict();
const Search = z.object({ query: z.string().trim().min(1).max(200) }).strict();

export interface BookEvidencePort {
  book(id: string): Promise<BookRow | null>;
  chapters(id: string): Promise<ReadonlyArray<ChapterRow>>;
  files(id: string): Promise<ReadonlyArray<string>>;
  read(id: string, path: string): Promise<string | null>;
  memory(id: string, through: number, query: string): Promise<unknown>;
}
export const defaultBookEvidencePort: BookEvidencePort = { book: readBook, chapters: listChapters, files: listBookFiles, read: readBookFile,
  /** 记忆证据走统一记忆中枢（@skoob/memory PG 叙事存储），按规范 domain='book' 查询，避免相对路径报错。 */
  async memory(id, through, query) {
    const needle = query.toLowerCase();
    const hit = (...parts: ReadonlyArray<string>) => parts.join(" ").toLowerCase().includes(needle);
    const [allFacts, summaries] = await Promise.all([
      memoryAllFactsAt("book", id, through),
      memorySummaries("book", id, 1, through),
    ]);
    const facts = allFacts
      .filter(fact => fact.sourceChapter <= through && hit(fact.subject, fact.predicate, fact.object))
      .sort((a, b) => (b.sourceChapter - a.sourceChapter) || ((a.id ?? 0) - (b.id ?? 0)))
      .slice(0, 30)
      .map(fact => ({ id: String(fact.id ?? ""), subject: fact.subject, predicate: fact.predicate, object: fact.object,
        source_chapter: fact.sourceChapter, valid_from_chapter: fact.validFromChapter, valid_until_chapter: fact.validUntilChapter }));
    const matched = summaries
      .filter(summary => hit(summary.title, summary.characters, summary.events, summary.stateChanges, summary.hookActivity))
      .sort((a, b) => b.chapter - a.chapter)
      .slice(0, 20)
      .map(summary => ({ chapter: summary.chapter, title: summary.title, characters: summary.characters, events: summary.events,
        state_changes: summary.stateChanges, hook_activity: summary.hookActivity }));
    return { facts, summaries: matched, truncated: facts.length > 30 || matched.length > 20,
      source: "统一记忆中枢（PostgreSQL 叙事记忆）", limitation: "派生记忆索引，须以章节原文核验；未命中不等于没有相关事实。本阶段未查询 Neo4j 或向量 RAG。" };
  },
};

/** One invocation, one owned book. Cache the first read so all reviewers share identical bytes. */

/** 发起人直接放行（不多打一次库）；否则看是不是共创者（共同拥有这本书）。 */
async function writableBy(book: { readonly id: string; readonly ownerUserId: string | null }, userId: string): Promise<boolean> {
  if (book.ownerUserId === userId) return true;
  return canWriteBook(book.id, userId).catch(() => false);
}

export class BookEvidenceReader {
  private snapshots = new Map<string, Promise<string>>();
  private memorySnapshots = new Map<string, Promise<unknown>>();
  private constructor(readonly ownerId: string, readonly request: BookReviewInput, readonly book: BookRow,
    readonly chapters: ReadonlyArray<ChapterRow>, readonly storyFiles: string[], readonly port: BookEvidencePort) {}

  static async create(ownerId: string, raw: unknown, port: BookEvidencePort = defaultBookEvidencePort) {
    const request = BookReviewRequest.parse(raw);
    const book = await port.book(request.bookId);
    if (!book || !await writableBy(book, ownerId)) throw new GeneralAgentError("NOT_FOUND", "书籍不存在或不属于当前用户", 404);
    const from = request.contextFromChapter ?? Math.max(1, request.chapter - 2);
    if (from > request.chapter || request.chapter - from > 50) throw new GeneralAgentError("INVALID_SCOPE", "审校上下文需为目标章节之前最多 50 章", 400);
    const chapters = (await port.chapters(request.bookId)).filter(chapter => chapter.number >= from && chapter.number <= request.chapter);
    if (!chapters.some(chapter => chapter.number === request.chapter)) throw new GeneralAgentError("CHAPTER_NOT_FOUND", "目标章节尚无已保存正文", 404);
    const files = (await port.files(request.bookId)).filter(file => file.startsWith("story/") && /\.(md|json)$/.test(file)
      && !file.split("/").some(part => !part || part === "." || part === "..") && !/[\\\0]/.test(file)).sort();
    return new BookEvidenceReader(ownerId, { ...request, contextFromChapter: from }, book, chapters, files, port);
  }
  /** Author chat can inspect its own saved book; the pinned chapter list still bounds every read. */
  static async forConversation(ownerId: string, bookId: string, port: BookEvidencePort = defaultBookEvidencePort) {
    const book = await port.book(bookId);
    if (!book || !await writableBy(book, ownerId)) throw new GeneralAgentError("NOT_FOUND", "书籍不存在或不属于当前用户", 404);
    const chapters = await port.chapters(bookId);
    const files = (await port.files(bookId)).filter(file => file.startsWith("story/") && /\.(md|json)$/.test(file)
      && !file.split("/").some(part => !part || part === "." || part === "..") && !/[\\\0]/.test(file)).sort();
    return new BookEvidenceReader(ownerId, { bookId, chapter: Math.max(0, ...chapters.map(chapter => chapter.number)), contextFromChapter: 1 }, book, chapters, files, port);
  }
  private async authorize() {
    const current = await this.port.book(this.book.id);
    if (!current || !await writableBy(current, this.ownerId)) throw new GeneralAgentError("NOT_FOUND", "本任务书籍已不可访问", 404);
  }
  async freezeStoryEvidence() {
    await this.authorize();
    return Promise.all(this.storyFiles.map(async file => {
      const page = await this.page(file, 0);
      return { ref: file, revision: page.sha256, digest: page.sha256, required: false };
    }));
  }
  private async page(file: string, offset: number, expectedHash?: string) {
    let cached = this.snapshots.get(file);
    if (!cached) {
      cached = this.port.read(this.book.id, file).then(text => {
        if (text === null) throw new GeneralAgentError("SOURCE_UNAVAILABLE", "资料内容暂不可读取，不能作为空白内容审校", 503);
        if (expectedHash && digest(text) !== expectedHash) throw new GeneralAgentError("RESOURCE_REVISION_CHANGED", "章节已更新，请重新发起审校", 409);
        return text;
      });
      this.snapshots.set(file, cached);
    }
    const text = await cached;
    return { bookId: this.book.id, source: file, sha256: digest(text), offset, text: text.slice(offset, offset + 12000),
      nextOffset: offset + 12000 < text.length ? offset + 12000 : null, totalChars: text.length };
  }
  async invoke(name: string, raw: unknown) {
    await this.authorize();
    if (name === "skoob_read_book") {
      Empty.parse(raw);
      return { bookId: this.book.id, title: this.book.title, chapter: this.request.chapter, contextFromChapter: this.request.contextFromChapter,
        bookUpdatedAt: this.book.updatedAt, chapters: this.chapters.map(chapter => ({ number: chapter.number, title: chapter.title, sha256: chapter.contentSha256 })),
        note: "设定文档是当前作者视角，可能包含后续大纲，不能用作角色当时已知事实。正文和记忆检索限制到目标章。" };
    }
    if (name === "skoob_read_chapter") {
      const args = Chapter.parse(raw); const chapter = this.chapters.find(item => item.number === args.chapter);
      if (!chapter) throw new GeneralAgentError("CHAPTER_OUT_OF_SCOPE", "章节超出本次审校授权范围", 403);
      if (!chapter.objectPath.startsWith("chapters/") || chapter.objectPath.split("/").includes("..")) throw new GeneralAgentError("INVALID_SOURCE", "章节正文路径无效", 409);
      return { ...await this.page(chapter.objectPath, args.offset, chapter.contentSha256), chapter: chapter.number };
    }
    if (name === "skoob_read_story") {
      const args = Story.parse(raw);
      if (!args.path) return { files: this.storyFiles.slice(args.offset, args.offset + 50), total: this.storyFiles.length,
        nextOffset: args.offset + 50 < this.storyFiles.length ? args.offset + 50 : null };
      if (!this.storyFiles.includes(args.path)) throw new GeneralAgentError("SOURCE_OUT_OF_SCOPE", "只能读取本书目录中已存在的设定文档", 403);
      return this.page(args.path, args.offset);
    }
    if (name === "skoob_search_memory") {
      const args = Search.parse(raw);
      let cached = this.memorySnapshots.get(args.query);
      if (!cached) { cached = this.port.memory(this.book.id, this.request.chapter, args.query); this.memorySnapshots.set(args.query, cached); }
      const data = await cached;
      return { bookId: this.book.id, throughChapter: this.request.chapter, sha256: digest(JSON.stringify(data)), data };
    }
    throw new GeneralAgentError("OMP_TOOL_FORBIDDEN", "此任务只能读取已授权书籍资料", 403);
  }
}
