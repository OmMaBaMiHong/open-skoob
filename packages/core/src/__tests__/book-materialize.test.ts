/**
 * 本地盘是**可重建的缓存**，不是真相。
 *
 * 真相是 PG（书的配置、章节登记）+ 对象存储（正文与设定的内容）。本地那份
 * 只为流水线「按文件读」而存在：每轮对话要读全部 story/*.md（实测 21 个），
 * 每个走一次对象存储是 20 倍往返；book.json 还有 60 多处读改写，而对象存储
 * 没有 compare-and-swap，并发就是丢更新。
 *
 * 所以问题不是「要不要本地」，而是「本地必须能重建」——换台机器、换个容器、
 * 清空磁盘之后照样跑得起来。从前缺的正是这一步：内容一直在往对象存储同步，
 * 却没有任何路径把它拉回来，第二个实例看到的是空目录。
 *
 * 用内存版持久化跑，因此不需要数据库。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, writeFile, mkdir, access } from "../state/book-fs.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateManager } from "../state/manager.js";
import {
  setBookPersistence, __resetBookPersistence,
  type BookPersistence, type BookChapterRecord,
} from "../state/book-persistence.js";
import type { BookConfig } from "../models/project.js";
import { bookFs } from "../state/book-fs.js";

/**
 * 「远端」的替身：PG 那部分是 books/chapters，对象存储那部分是 files。
 * 用例只关心「本地空了能不能从远端拉回来」，不需要真的起数据库。
 */
function fakeRemote(): BookPersistence & { files: Map<string, Map<string, string>> } {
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
  return {
    files,
    async saveBook(config) { books.set(config.id, config); },
    async loadBook(bookId) { return books.get(bookId) ?? null; },
    async listBooks() { return [...books.keys()]; },
    async deleteBook(bookId) { books.delete(bookId); files.delete(bookId); },
    async listChapters(bookId) { return chapters.get(bookId) ?? []; },
    async saveChapters(bookId, rows) { chapters.set(bookId, rows); },
    async putFile(bookId, relPath, content) { bucket(bookId).set(relPath, content); },
    async readFile(bookId, relPath) { return bucket(bookId).get(relPath) ?? null; },
    async listFiles(bookId) { return [...bucket(bookId).keys()]; },
  };
}

let root: string;
let persistence: ReturnType<typeof fakeRemote>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "skoob-materialize-"));
  persistence = fakeRemote();
  setBookPersistence(persistence);
});

afterEach(async () => {
  __resetBookPersistence();
  await rm(root, { recursive: true, force: true });
});

/** 远端已有一本书：配置在「PG」，正文与设定在「对象存储」。 */
async function seedRemote(bookId: string): Promise<void> {
  await persistence.saveBook({
    id: bookId, title: bookId, genre: "仙侠", language: "zh",
  } as never);
  await persistence.putFile(bookId, "chapters/0001.md", "# 第一章\n雨夜。");
  await persistence.putFile(bookId, "story/book_rules.md", "# 规则\n不写现代科技。");
  await persistence.putFile(bookId, "story/outline/story_frame.md", "# 框架\n三幕。");
}

/** StateManager 的根目录就是 root —— 抽出来是为了让下面的用例读起来短一点。 */
const bookRoot = (): string => root;

describe("本地缓存可重建", () => {
  it("换台机器（本地空目录）→ 从对象存储把正文与设定拉回来", async () => {
    const bookId = "雨城";
    await seedRemote(bookId);

    // 全新实例：books/ 下什么都没有
    const state = new StateManager(root);
    await state.loadBookConfig(bookId);

    await expect(bookFs.readFile(join(root, "books", bookId, "chapters/0001.md"), "utf-8"))
      .resolves.toContain("雨夜");
    await expect(bookFs.readFile(join(root, "books", bookId, "story/book_rules.md"), "utf-8"))
      .resolves.toContain("不写现代科技");
    // 嵌套目录也要建出来
    await expect(bookFs.readFile(join(root, "books", bookId, "story/outline/story_frame.md"), "utf-8"))
      .resolves.toContain("三幕");
  });

  it("**不覆盖已存在的本地文件** —— 本地可能比远端新", async () => {
    /*
     * 同步发生在写完之后。进程被杀时会留下一个只在本地的最新版本，
     * 拉取时覆盖它就是拿旧内容盖掉新内容，而这类丢失事后完全查不出来。
     * 防并发写靠的是书锁，不是这里。
     */
    const bookId = "雨城";
    await seedRemote(bookId);
    const local = join(root, "books", bookId, "chapters/0001.md");
    await bookFs.mkdir(join(root, "books", bookId, "chapters"), { recursive: true });
    await bookFs.writeFile(local, "# 第一章\n本地改过的更新版本。", "utf-8");

    const state = new StateManager(root);
    await state.materializeBookFiles(bookId, true);

    await expect(readFile(local, "utf-8")).resolves.toContain("本地改过的更新版本");
  });

  it("远端没有副本（新书 / 没配对象存储）→ 什么都不做，不报错", async () => {
    const bookId = "全新的书";
    await persistence.saveBook({ id: bookId, title: bookId } as never);

    const state = new StateManager(root);
    await expect(state.materializeBookFiles(bookId)).resolves.toBeUndefined();
    await expect(bookFs.access(join(root, "books", bookId, "chapters"))).rejects.toThrow();
  });

  it("接了真相源就不再写本机副本：读写只走真相源（2026-09-24 统一真相源）", async () => {
    const bookId = "雨城";
    await seedRemote(bookId);
    const state = new StateManager(root);
    await state.materializeBookFiles(bookId, true);

    // 本机盘上不该出现任何副本（裸 fs 断言）——以前「本地有就不覆盖」，拉过一次之后修订永远同步不下来。
    const { access: fsAccess } = await import("node:fs/promises");
    await expect(fsAccess(join(root, "books", bookId, "chapters/0001.md"))).rejects.toThrow();

    // 远端后来改了：经门面读到的立刻就是新版本。
    await persistence.putFile(bookId, "chapters/0001.md", "# 第一章\n改过的雨夜。");
    await expect(readFile(join(root, "books", bookId, "chapters/0001.md"), "utf-8")).resolves.toContain("改过的雨夜");
  });

  it("不写章节的改动也要同步上去 —— 释放写锁时收口", async () => {
    /*
     * 从前同步只挂在「写章节索引」那一处：改了世界观、跑了一次审计却没写
     * 章节时，索引不动，同步就不会发生，那些文件永远留在本地。实测线上那本
     * 书就有一个这样的文件（story/audit_drift.md）——换台机器直接就没了。
     */
    const bookId = "雨城";
    await seedRemote(bookId);
    const state = new StateManager(bookRoot());

    const release = await state.acquireBookLock(bookId);
    // 只改设定，一个字的正文都不写
    const drift = join(root, "books", bookId, "story", "audit_drift.md");
    await bookFs.mkdir(join(root, "books", bookId, "story"), { recursive: true });
    await bookFs.writeFile(drift, "# 漂移\n第 3 章人设与档案不符。", "utf-8");
    await release();

    expect(persistence.files.get(bookId)?.get("story/audit_drift.md"))
      .toContain("人设与档案不符");
  });
});
