/**
 * 书往哪儿存 —— 由宿主在启动时接上。
 *
 * 为什么是注册而不是参数：`db/` 是 core 的独立子路径，**主 barrel 不该
 * import 它**（那样 `import "@skoob/core"` 就会把 pg 驱动一起拉进来）。
 * 而 StateManager 是从主 barrel 出去的，所以真实现只能在边界上注入。
 * 与 play-graph-persistence 同一套做法。
 *
 * 默认是**进程内内存**：用例开箱可用，语义也诚实（新进程从空开始），
 * 不会偷偷往某个目录里写文件。生产必须调 setBookPersistence，
 * studio 在启动自检旁边接。
 *
 * ── 为什么书要进库 ──
 * 原来整本书摊在 `books/<id>/`：磁盘是真相源，对象存储只是跑完一整本才做
 * 一次的快照。对平台来说这三条都成立：换机器要搬目录、作品库得逐个读
 * book.json 才列得出来、误删就没了。书稿是用户自己写出来的东西，
 * 丢了没法重建。
 */
import type { BookConfig } from "../models/book.js";
import type { ChapterMeta } from "../models/chapter.js";
import { AsyncLocalStorage } from "node:async_hooks";

export interface BookChapterRecord {
  readonly meta: ChapterMeta;
  /** 正文在对象存储里的相对键（`chapters/0001_x.md`）。 */
  readonly objectPath: string;
  readonly contentSha256: string;
}

export interface BookFileSnapshot {
  readonly content: string | null;
  readonly objectPath: string;
  readonly contentSha256: string | null;
  readonly revisionId: string | null;
}

export interface BookPersistence {
  saveBook(config: BookConfig): Promise<void>;
  loadBook(bookId: string): Promise<BookConfig | null>;
  listBooks(): Promise<ReadonlyArray<string>>;
  deleteBook(bookId: string): Promise<void>;

  listChapters(bookId: string, number?: number): Promise<ReadonlyArray<BookChapterRecord>>;
  saveChapters(bookId: string, rows: ReadonlyArray<BookChapterRecord>): Promise<void>;

  /** 书内文件（正文、世界观、大纲、角色卡…）。相对 `books/<id>/`。 */
  putFile(bookId: string, relPath: string, content: string): Promise<void>;
  readFile(bookId: string, relPath: string): Promise<string | null>;
  /** One committed source revision and its content; null revision means legacy. */
  readFileSnapshot?(bookId: string, relPath: string): Promise<BookFileSnapshot>;
  /**
   * 二进制通道：EPUB/PNG 这类内容过一遍 utf-8 字符串就毁了，必须原样字节。
   * 实现方可选——门面在缺失时会明确报错，而不是悄悄把字节转成字符串存坏。
   */
  putFileBytes?(bookId: string, relPath: string, content: Uint8Array): Promise<void>;
  readFileBytes?(bookId: string, relPath: string): Promise<Uint8Array | null>;
  listFiles(bookId: string): Promise<ReadonlyArray<string>>;
  /** 删一个书内文件。删不掉不抛——调用方多半在 `.catch(() => undefined)`。 */
  deleteFile(bookId: string, relPath: string): Promise<void>;
}

function memoryPersistence(): BookPersistence {
  const books = new Map<string, BookConfig>();
  const chapters = new Map<string, ReadonlyArray<BookChapterRecord>>();
  const files = new Map<string, Map<string, string>>();
  const bucket = (id: string): Map<string, string> => {
    const existing = files.get(id);
    if (existing) return existing;
    const created = new Map<string, string>();
    files.set(id, created);
    return created;
  };
  const byteFiles = new Map<string, Map<string, Uint8Array>>();
  const byteBucket = (id: string): Map<string, Uint8Array> => {
    const existing = byteFiles.get(id);
    if (existing) return existing;
    const created = new Map<string, Uint8Array>();
    byteFiles.set(id, created);
    return created;
  };
  return {
    async saveBook(config) { books.set(config.id, config); },
    async loadBook(bookId) { return books.get(bookId) ?? null; },
    async listBooks() { return [...books.keys()]; },
    async deleteBook(bookId) { books.delete(bookId); chapters.delete(bookId); files.delete(bookId); byteFiles.delete(bookId); },
    async listChapters(bookId, number) {
      const rows = chapters.get(bookId) ?? [];
      return number === undefined ? rows : rows.filter(row => row.meta.number === number);
    },
    async saveChapters(bookId, rows) { chapters.set(bookId, rows); },
    async putFile(bookId, relPath, content) { bucket(bookId).set(relPath, content); },
    async readFile(bookId, relPath) { return bucket(bookId).get(relPath) ?? null; },
    async listFiles(bookId) { return [...bucket(bookId).keys()]; },
    async deleteFile(bookId, relPath) { bucket(bookId).delete(relPath); byteBucket(bookId).delete(relPath); },
    async putFileBytes(bookId, relPath, content) { byteBucket(bookId).set(relPath, content); },
    async readFileBytes(bookId, relPath) { return byteBucket(bookId).get(relPath) ?? null; },
  };
}

let current: BookPersistence | null = null;
const scopedPersistence = new AsyncLocalStorage<BookPersistence>();

/** 在本次结算规划内截取目标写入；不替换宿主持久层，不发正式文件变更事件。 */
export function withBookPersistence<T>(persistence: BookPersistence, run: () => T): T {
  return scopedPersistence.run(persistence, run);
}
/*
 * 兜底实现必须是**单例**。原来是 `current ?? memoryPersistence()`——每次调用
 * new 一个新的，写进去的下一次就读不到了。宿主没接时（用例、构建期）
 * 表现是「写了没报错，读回来是空」，最难查的那种。
 */
let fallback: BookPersistence | null = null;

export function setBookPersistence(persistence: BookPersistence): void {
  current = withChangeEvents(persistence);
}

/**
 * 书稿内容变更通知（2026-09-24）。
 *
 * 真相源只有一份：PG（书与章节索引）+ 对象存储（正文、大纲、角色卡…）。图谱、RAG 向量
 * 这些是**派生索引**，只能从真相源刷新。以前它们在「流程推进」时从步骤快照重灌，
 * 修订、编辑、改名改的是真相源，派生索引永远停在旧快照。
 *
 * 所有写入最终都经过这里的 putFile/deleteFile（门面 book-fs 与直接调用持久层的代码都算），
 * 所以在这一层发通知就不会漏任何写入路径；订阅方（studio）按路径决定同步什么。
 */
export interface BookFileChange {
  readonly bookId: string;
  readonly relPath: string;
  readonly change: "put" | "delete";
}
type BookFileListener = (event: BookFileChange) => void;
const listeners = new Set<BookFileListener>();

export function onBookFileChanged(listener: BookFileListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function emit(event: BookFileChange): void {
  for (const listener of listeners) {
    try { listener(event); } catch (error) {
      console.warn(`[book-persistence] change listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function withChangeEvents(persistence: BookPersistence): BookPersistence {
  // 以原对象为原型：类实例的方法与 this 都保留，只覆盖两个写方法。
  return Object.assign(Object.create(persistence) as BookPersistence, {
    async putFile(bookId: string, relPath: string, content: string) {
      await persistence.putFile(bookId, relPath, content);
      emit({ bookId, relPath, change: "put" });
    },
    async deleteFile(bookId: string, relPath: string) {
      await persistence.deleteFile(bookId, relPath);
      emit({ bookId, relPath, change: "delete" });
    },
  });
}

/** 宿主接上了没有。没接时 StateManager 退回自己的本地目录。 */
export function hasBookPersistence(): boolean {
  return current !== null;
}

export function getBookPersistence(): BookPersistence {
  const scoped = scopedPersistence.getStore();
  if (scoped) return scoped;
  if (current) return current;
  fallback ??= withChangeEvents(memoryPersistence());
  return fallback;
}

/** 仅测试用：回到「没接」状态。 */
export function __resetBookPersistence(): void {
  current = null;
  fallback = null;
}
