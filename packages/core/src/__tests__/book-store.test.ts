/**
 * 书：元数据与章节索引在 PG，正文与设定文档在对象存储。
 *
 * 替代「整本书摊在 books/<id>/」。书稿是**用户自己写出来的东西**，丢了没法
 * 重建；而老形状里磁盘是真相源、对象存储只是跑完一整本才做一次的快照，
 * 作品库还要逐个读 book.json 才能列出来。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import {
  saveBook, readBook, listBookRows, listChapters, upsertChapter,
  replaceChapters, nextChapterNumber, assertBookId, bookPrefix, type BookRow,
} from "../db/book-store.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

const CFG = {
  id: "wu-hai", title: "墟海灯塔", genre: "科幻/末世废土", platform: "tomato",
  status: "outlining", targetChapters: 6, chapterWordCount: 2000, language: "zh",
  creationMode: "conversation",
  createdAt: "2026-09-05T00:00:00.000Z", updatedAt: "2026-09-05T00:00:00.000Z",
};

const chapter = (n: number, extra: Record<string, unknown> = {}) => ({
  number: n, title: `第${n}章`, status: "draft", wordCount: 2000,
  objectPath: `chapters/000${n}_x.md`, contentSha256: "a".repeat(64), meta: {}, ...extra,
});

describe("对象键", () => {
  it("按 bookId 分前缀", () => {
    expect(bookPrefix("墟海灯塔")).toBe("books/墟海灯塔/");
  });

  it("脏 bookId 一律拒 —— 它会被拼进对象键", () => {
    for (const bad of ["", "a/b", "../escape", "a\\b"]) {
      expect(() => assertBookId(bad)).toThrow(/bookId is invalid/u);
    }
    // 中文书名是合法的：它只是不能带路径分隔符
    expect(() => assertBookId("墟海灯塔")).not.toThrow();
  });
});

describeDb("书的元数据（PG）", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("book"); }, 60_000);
  beforeEach(async () => { await pg.truncateAll(); });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  it("renames only metadata and preserves the ID, owner, loop, templates and chapters", async () => {
    const api = await import("../db/book-store.js") as unknown as { renameBook: (id: string, title: string, user: string) => Promise<BookRow> };
    expect(api.renameBook).toBeTypeOf("function");
    const config = { ...CFG, creationLoop: { loopId: "keep", status: "awaiting_review" }, templateIds: ["mother", "remold-policy"] };
    await saveBook(config, "u1");
    await upsertChapter(CFG.id, chapter(1));
    const before = await readBook(CFG.id);
    await api.renameBook(CFG.id, " 新书名 ", "u1");
    const after = await readBook(CFG.id);
    expect(after?.id).toBe(before?.id);
    expect(after?.ownerUserId).toBe("u1");
    expect(after?.title).toBe("新书名");
    expect(after?.config).toEqual({ ...before!.config, title: "新书名", updatedAt: expect.any(String) });
    expect(await listChapters(CFG.id)).toEqual([chapter(1)]);
    await expect(api.renameBook(CFG.id, "他人改名", "u2")).rejects.toThrow("无权");
    await expect(api.renameBook(CFG.id, " ", "u1")).rejects.toThrow("书名");
    await expect(api.renameBook("missing", "新名", "u1")).rejects.toThrow("无权");
    expect((await readBook(CFG.id))?.title).toBe("新书名");
  });

  it("存 → 读回，完整配置一个字段不丢", async () => {
    await saveBook({ ...CFG, creationLoop: { loopId: "x", strategy: "simulate" }, tianyanGraphId: "g1" });
    const row = await readBook("wu-hai");
    expect(row).toMatchObject({ title: "墟海灯塔", creationMode: "conversation", targetChapters: 6 });
    // 列是投影，JSONB 才是全量——嵌套结构不能在往返里丢掉
    expect(row?.config).toMatchObject({
      creationLoop: { loopId: "x", strategy: "simulate" }, tianyanGraphId: "g1",
    });
  });

  it("重复保存是更新 —— 写作过程中每章都会写一次", async () => {
    // 作品库按人列，所以建书时要有主人；不给主人的书是无主的，谁都看不到。
    await saveBook(CFG, "u1");
    await saveBook({ ...CFG, status: "writing", title: "改了名" }, "u1");
    const rows = await listBookRows("u1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "writing", title: "改了名" });
  });

  it("创作模式脏值落回引导，不抛 —— 老书没有这个字段", async () => {
    await saveBook({ ...CFG, creationMode: "什么鬼" });
    expect((await readBook("wu-hai"))?.creationMode).toBe("guided");
    await saveBook({ ...CFG, id: "b2", creationMode: undefined });
    expect((await readBook("b2"))?.creationMode).toBe("guided");
  });

  it("不存在的书返回 null", async () => {
    expect(await readBook("nope")).toBeNull();
  });
});

describeDb("章节索引（PG）", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("book"); }, 60_000);
  beforeEach(async () => { await pg.truncateAll(); await saveBook(CFG); });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  it("逐章写入，按章号有序读回", async () => {
    await upsertChapter("wu-hai", chapter(2));
    await upsertChapter("wu-hai", chapter(1));
    expect((await listChapters("wu-hai")).map((c) => c.number)).toEqual([1, 2]);
  });

  it("同一章重写是更新，不是插两条", async () => {
    await upsertChapter("wu-hai", chapter(1));
    await upsertChapter("wu-hai", chapter(1, { title: "改了", wordCount: 3000 }));
    const rows = await listChapters("wu-hai");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "改了", wordCount: 3000 });
  });

  it("下一章章号：空书是 1，写到第 3 章就是 4", async () => {
    expect(await nextChapterNumber("wu-hai")).toBe(1);
    for (const n of [1, 2, 3]) await upsertChapter("wu-hai", chapter(n));
    expect(await nextChapterNumber("wu-hai")).toBe(4);
  });

  it("整份替换：重排章节时旧的要清掉", async () => {
    for (const n of [1, 2, 3]) await upsertChapter("wu-hai", chapter(n));
    await replaceChapters("wu-hai", [chapter(1), chapter(2)]);
    expect((await listChapters("wu-hai")).map((c) => c.number)).toEqual([1, 2]);
  });

  it("删书连带删章 —— 外键级联，不留孤儿", async () => {
    await upsertChapter("wu-hai", chapter(1));
    const { deleteBook } = await import("../db/book-store.js");
    await deleteBook("wu-hai");
    expect(await readBook("wu-hai")).toBeNull();
    expect(await listChapters("wu-hai")).toEqual([]);
  });
});
