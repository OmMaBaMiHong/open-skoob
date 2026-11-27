/**
 * 派生索引同步（2026-09-24）：书稿真相源（PG + 对象存储）一变，图谱与 RAG 向量从真相源刷新。
 *
 * 真相只有一份。图谱 Chapter 节点只存引用（路径、指纹、标题、字数），RAG 正文块是检索索引——
 * 两者都只能从真相源派生，不能再从流程步骤快照灌（那样修订、编辑、改名永远同步不过去）。
 *
 * 订阅 core 的 onBookFileChanged：所有写入（生成、修订、手动编辑、整章替换、改名）最终都经过
 * 持久层 putFile/deleteFile。通知加速刷新，持久来源对账恢复遗漏和失败。按路径决定同步什么：
 * - chapters/NNNN_*.md → 图谱章节引用 + 向量完成后原子替换；
 * - story/roles/{主要角色,次要角色}/<名字>.md → 图谱角色档案。
 * 同一文件短时间多次写入合并为一次（修订会先写正文再写索引，重命名会连写多个文件）。
 * 内容指纹没变就跳过，不重复做向量化。
 */
import { createHash } from "node:crypto";
import { getBookPersistence, onBookFileChanged, type BookFileChange } from "@skoob/core";
import type { BookProjectionJournal, BookProjectionStatus } from "@skoob/core/db";

export interface BookContentSyncDeps {
  /** 书的图谱 id（没有图谱的书只做 RAG）。 */
  readonly graphIdOf: (bookId: string) => Promise<string | null>;
  readonly chapterTitleOf: (bookId: string, chapterNumber: number) => Promise<string | null>;
  readonly setChapter?: (graphId: string, chapter: { number: number; title: string; objectPath: string; contentSha256: string; wordCount: number }) => Promise<unknown>;
  readonly clearChapterSource?: (graphId: string, chapterNumber: number) => Promise<unknown>;
  readonly writeRoleProfile?: (graphId: string, role: { name: string; profile: string; tier: "major" | "minor" }) => Promise<unknown>;
  readonly deleteChapterChunks?: (bookId: string, chapterNumber: number) => Promise<void>;
  readonly ingestChapter?: (bookId: string, chapter: { number: number; title: string; content: string }) => Promise<void>;
  /**
   * RAG 里这一章是否已是这份正文（非空块且正文指纹完全一致）。
   * 是就不删不重建——重建要做向量化与实体抽取（调模型），内容没变不该再花这笔钱。
   */
  readonly chunksUpToDate?: (bookId: string, chapterNumber: number, rawText: string, bodySha: string) => Promise<boolean>;
  /** Repair title and graph ownership of verified chunks without model calls. */
  readonly repairChapterChunks?: (bookId: string, chapter: { number: number; title: string; graphId: string | null }) => Promise<void>;
  /** 合并窗口（毫秒），测试可设 0。 */
  readonly debounceMs?: number;
  readonly journal?: BookProjectionJournal;
  /** Production identity is the book owner, including background retries. */
  readonly runAsBookOwner?: <T>(bookId: string, run: () => Promise<T>) => Promise<T>;
  /** Automatic scan interval; zero lets tests/maintenance drive reconcile explicitly. */
  readonly reconcileMs?: number;
  /** The supplied ingest atomically replaces the chapter after embedding succeeds. */
  readonly replacesChapterChunks?: boolean;
}

const CHAPTER_FILE = /^chapters\/(\d{4})[^/]*\.md$/u;
const ROLE_FILE = /^story\/roles\/(主要角色|次要角色)\/(.+)\.md$/u;

/** 章节文件首行是「# 第N章 标题」：入库与字数都按正文算。 */
export function chapterBody(text: string): string {
  return text.replace(/^\s*#[^\n]*(?:\n+|$)/u, "").trim();
}

/** A matching subset of old chunk text does not prove the full chapter was indexed. */
export function chapterChunksMatchBody(existing: { texts: readonly string[]; sha: string | null }, bodySha: string): boolean {
  return existing.texts.length > 0 && existing.sha === bodySha;
}

export interface BookContentSync {
  readonly stop: () => void;
  readonly reconcile: () => Promise<void>;
  readonly status: (bookId: string) => Promise<BookProjectionStatus[]>;
  /** 把一本书的全部章节与角色卡从真相源重同步到图谱与 RAG（改造前写入的书、索引重建时用）。 */
  readonly resyncBook: (bookId: string) => Promise<{ chapters: number; roles: number; failed: number; firstError?: string }>;
}

export function startBookContentSync(deps: BookContentSyncDeps): BookContentSync {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const lastSha = new Map<string, string>();
  const chapterRuns = new Map<string, Promise<void>>();
  const debounceMs = deps.debounceMs ?? 3000;
  let stopped = false;
  let polling: Promise<void> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const tracked = async (bookId: string, target: string, relPath: string,
    prepare: (prior?: BookProjectionStatus) => Promise<{ version: string; bodySha: string | null; run: () => Promise<void> }>, force = false) => {
    const journal = deps.journal;
    let attempted = false;
    try {
      const prior = (await journal?.list(bookId, target))?.[0];
      const plan = await prepare(prior);
      if (!force && prior?.successVersion === plan.version && prior.status === "succeeded") return;
      if (!force && prior?.attemptedVersion === plan.version && prior.retryAt && Date.parse(prior.retryAt) > Date.now()) return;
      await journal?.attempt(bookId, target, relPath, plan.version);
      attempted = true;
      await plan.run();
      await journal?.succeed(bookId, target, plan.version, plan.bodySha);
    } catch (error) {
      if (journal) {
        if (!attempted) await journal.attempt(bookId, target, relPath, "source-unavailable");
        await journal.fail(bookId, target, error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  };

  const schedule = (key: string, run: () => Promise<void>) => {
    const pending = timers.get(key);
    if (pending) clearTimeout(pending);
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      void run().catch((error) => {
        console.warn(`[book-sync] ${key} failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, debounceMs));
  };

  const clearChapterIndexes = async (bookId: string, chapterNumber: number, graphId: string | null) => {
    lastSha.delete(`${bookId}#${chapterNumber}`);
    // Both projections must be attempted even when one backend is unavailable.
    // Wait for both so cleanup cannot overtake a later write in the chapter queue.
    const results = await Promise.allSettled([
      graphId ? deps.clearChapterSource?.(graphId, chapterNumber) : undefined,
      deps.deleteChapterChunks?.(bookId, chapterNumber),
    ]);
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, failures.map(error => String(error)).join("; "));
  };

  const syncChapterNow = async (event: BookFileChange, chapterNumber: number, force = false) => {
    const key = `${event.bookId}#${chapterNumber}`;
    return tracked(event.bookId, `chapter:${chapterNumber}`, event.relPath, async (prior) => {
      const graphId = await deps.graphIdOf(event.bookId);
      const persistence = getBookPersistence();
      let relPath = event.relPath;
      if (event.change === "delete") {
        const prefix = `chapters/${String(chapterNumber).padStart(4, "0")}`;
        relPath = (await persistence.listFiles(event.bookId)).find(file => file.startsWith(prefix) && file.endsWith(".md")) ?? "";
      }
      const snapshot = !relPath ? null : persistence.readFileSnapshot
        ? await persistence.readFileSnapshot(event.bookId, relPath)
        : { content: await persistence.readFile(event.bookId, relPath), objectPath: `books/${event.bookId}/${relPath}`, contentSha256: null, revisionId: null };
      if (relPath && snapshot?.content === null) throw new Error(`Chapter source unavailable: ${relPath}`);
      const raw = snapshot?.content ?? "";
      const body = chapterBody(raw);
      const sha = body ? digest(body) : null;
      const title = (await deps.chapterTitleOf(event.bookId, chapterNumber)) ?? `第${chapterNumber}章`;
      const version = digest(JSON.stringify([snapshot?.revisionId, digest(raw), snapshot?.objectPath, graphId, title, Boolean(deps.ingestChapter)]));
      return { version, bodySha: deps.ingestChapter ? sha : null, run: async () => {
        if (!body) { await clearChapterIndexes(event.bookId, chapterNumber, graphId); return; }
        const wordCount = body.replace(/\s+/gu, "").length;
        if (graphId) await deps.setChapter?.(graphId, { number: chapterNumber, title, objectPath: snapshot!.objectPath,
          contentSha256: snapshot!.contentSha256 ?? sha!, wordCount });
        // A failed delete/ingest can leave chunks different from the last successful bodySha.
        // Production always verifies storage, including retries after a partial graph write.
        const verified = await deps.chunksUpToDate?.(event.bookId, chapterNumber, raw, sha!);
        const remembered = !deps.chunksUpToDate && !force && (deps.journal
          ? prior?.status === "succeeded" && prior.bodySha === sha
          : lastSha.get(key) === sha);
        if (verified || remembered) {
          await deps.repairChapterChunks?.(event.bookId, { number: chapterNumber, title, graphId });
          lastSha.set(key, sha!);
          return;
        }
        if (!deps.replacesChapterChunks) await deps.deleteChapterChunks?.(event.bookId, chapterNumber);
        await deps.ingestChapter?.(event.bookId, { number: chapterNumber, title, content: body });
        lastSha.set(key, sha!);
        console.log(`[book-sync] ${event.bookId} 第${chapterNumber}章 → 图谱引用 + RAG（${wordCount} 字）`);
      } };
    }, force);
  };

  // Debouncing does not cancel work already in flight. Keep each chapter's writes
  // ordered so an older graph update cannot restore a subsequently deleted source.
  const syncChapter = (event: BookFileChange, chapterNumber: number, force = false): Promise<void> => {
    const key = `${event.bookId}#${chapterNumber}`;
    const previous = chapterRuns.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => syncChapterNow(event, chapterNumber, force));
    chapterRuns.set(key, current);
    const release = () => { if (chapterRuns.get(key) === current) chapterRuns.delete(key); };
    void current.then(release, release);
    return current;
  };

  const syncRole = async (event: BookFileChange, tierDir: string, name: string, force = false) => {
    return tracked(event.bookId, `role:${event.relPath}`, event.relPath, async () => {
      const graphId = await deps.graphIdOf(event.bookId);
      const profile = event.change === "delete" ? "" : (await getBookPersistence().readFile(event.bookId, event.relPath))?.trim();
      if (profile === undefined) throw new Error(`Role source unavailable: ${event.relPath}`);
      const version = digest(JSON.stringify([graphId, profile]));
      return { version, bodySha: null, run: async () => {
        // Preserve existing role deletion semantics; never delete a story entity with its card.
        if (graphId && profile && deps.writeRoleProfile) await deps.writeRoleProfile(graphId, { name, profile, tier: tierDir === "主要角色" ? "major" : "minor" });
      } };
    }, force);
  };

  const stop = onBookFileChanged((event) => {
    if (stopped) return;
    if (deps.journal) {
      if (CHAPTER_FILE.test(event.relPath) || ROLE_FILE.test(event.relPath)) schedule(event.bookId, () => resyncBook(event.bookId, false).then(() => undefined));
      return;
    }
    const chapter = CHAPTER_FILE.exec(event.relPath);
    if (chapter) {
      const chapterNumber = Number(chapter[1]);
      if (chapterNumber > 0) schedule(`${event.bookId}#ch${chapterNumber}`, () => syncChapter(event, chapterNumber));
      return;
    }
    const role = ROLE_FILE.exec(event.relPath);
    if (role) schedule(`${event.bookId}#role:${event.relPath}`, () => syncRole(event, role[1]!, role[2]!));
  });

  const resyncBookNow = async (bookId: string, force: boolean) => {
    let chapters = 0;
    let roles = 0;
    let failed = 0;
    let firstError: string | undefined;
    // 逐项独立：一章失败（比如向量服务暂时连不上）不拖垮整本书，失败数如实返回。
    const attempt = async (run: () => Promise<void>) => {
      try { await run(); return true; } catch (error) {
        failed += 1;
        firstError ??= error instanceof Error ? error.message : String(error);
        return false;
      }
    };
    const livePaths = await getBookPersistence().listFiles(bookId);
    const live = new Set(livePaths);
    const paths = [...new Set([...livePaths, ...(await deps.journal?.sourcePaths(bookId) ?? []), ...(await deps.journal?.list(bookId) ?? []).map(row => row.relPath)])];
    const seenChapters = new Set<number>();
    for (const relPath of paths) {
      if (stopped) break;
      const change = live.has(relPath) ? "put" as const : "delete" as const;
      const chapter = CHAPTER_FILE.exec(relPath);
      if (chapter && Number(chapter[1]) > 0) {
        const number = Number(chapter[1]);
        if (seenChapters.has(number)) continue;
        seenChapters.add(number);
        if (!deps.journal) lastSha.delete(`${bookId}#${number}`);
        if (await attempt(() => syncChapter({ bookId, relPath, change }, number, force))) chapters += 1;
        continue;
      }
      const role = ROLE_FILE.exec(relPath);
      if (role && await attempt(() => syncRole({ bookId, relPath, change }, role[1]!, role[2]!, force))) roles += 1;
    }
    return { chapters, roles, failed, ...(firstError ? { firstError } : {}) };
  };

  type SyncResult = { chapters: number; roles: number; failed: number; firstError?: string };
  const bookRuns = new Map<string, Promise<SyncResult>>();
  let bookTail: Promise<unknown> = Promise.resolve();
  const resyncBook = (bookId: string, force = true): Promise<SyncResult> => {
    const key = `${bookId}:${force}`;
    const existing = bookRuns.get(key);
    if (existing) return existing;
    const pending = bookTail.catch(() => undefined).then(async () => {
      if (stopped) return { chapters: 0, roles: 0, failed: 0 };
      const run = () => deps.runAsBookOwner ? deps.runAsBookOwner(bookId, () => resyncBookNow(bookId, force)) : resyncBookNow(bookId, force);
      return (deps.journal ? await deps.journal.withBookLock(bookId, run) : await run()) ?? { chapters: 0, roles: 0, failed: 0 };
    });
    bookRuns.set(key, pending);
    bookTail = pending;
    const release = () => { if (bookRuns.get(key) === pending) bookRuns.delete(key); };
    void pending.then(release, release);
    return pending;
  };
  const reconcile = (): Promise<void> => {
    if (polling) return polling;
    polling = (async () => {
      for (const bookId of await deps.journal?.listBooks() ?? []) {
        if (stopped) break;
        try { await resyncBook(bookId, false); }
        catch (error) { console.warn(`[book-sync] reconcile ${bookId}: ${String(error)}`); }
      }
    })().finally(() => { polling = undefined; });
    return polling;
  };
  const poll = () => {
    if (stopped) return;
    void reconcile().catch(error => console.warn(`[book-sync] reconcile failed: ${String(error)}`)).finally(() => {
      if (!stopped) { pollTimer = setTimeout(poll, deps.reconcileMs ?? 60_000); pollTimer.unref?.(); }
    });
  };
  if (deps.journal && deps.reconcileMs !== 0) { pollTimer = setTimeout(poll, deps.reconcileMs ?? 1000); pollTimer.unref?.(); }
  return {
    stop: () => {
      stopped = true;
      stop();
      if (pollTimer) clearTimeout(pollTimer);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
    resyncBook, reconcile,
    status: (bookId) => deps.journal?.list(bookId) ?? Promise.resolve([]),
  };
}
