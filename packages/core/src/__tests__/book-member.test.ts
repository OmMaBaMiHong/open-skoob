/**
 * 共创成员与邀请（编剧室模式，docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步）：
 *   - 发起人 = book.owner_user_id；共创者能写、围观者只读；没关系的人什么都不是；
 *   - 只有能写的人能发邀请；过期 / 撤销的邀请无效；接受后进书库、能围观；
 *   - 删书带走成员、邀请、化身绑定。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { bookRole, canWriteBook, canSpectateBook, listBookListPage, listBookRows, upsertChapter, readBook } from "../db/book-store.js";
import {
  createBookInvite, readBookInvite, acceptBookInvite, revokeBookInvite, removeBookMember, listBookMembers,
} from "../db/book-member-store.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

describeDb("共创成员与邀请", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("book-member"); }, 60_000);
  beforeEach(async () => {
    await pg.truncateAll();
    await pg.pool.query("INSERT INTO book(slug,title,config,owner_user_id) VALUES('room-book','编剧室测试书','{}','alice')");
  });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  it("returns list progress and three loop fields without loading chapter records or private loop context", async () => {
    const loop = { loopId: "kept", status: "awaiting_review", strategy: "simulate", context: "private detail" };
    await pg.pool.query("UPDATE book SET config=$1 WHERE slug='room-book'", [{ creationLoop: loop }]);
    expect((await listBookListPage("alice"))[0]).toMatchObject({ chaptersWritten: 0, creationLoop: { loopId: "kept", status: "awaiting_review", strategy: "simulate" } });
    expect((await listBookListPage("alice"))[0].creationLoop).not.toHaveProperty("context");
    for (const [number, status] of [[1,"draft"],[2,"planned"],[3,"draft"]] as const) {
      await upsertChapter("room-book", { number, title: String(number), status, wordCount: 10, objectPath: "", contentSha256: "", meta: {} });
    }
    expect((await listBookListPage("alice"))[0].chaptersWritten).toBe(1);
    await upsertChapter("room-book", { number: 2, title: "2", status: "draft", wordCount: 10, objectPath: "", contentSha256: "", meta: {} });
    expect((await listBookListPage("alice"))[0].chaptersWritten).toBe(3);
    expect((await readBook("room-book"))?.config.creationLoop).toEqual(loop);
    expect(await listBookListPage("outsider")).toEqual([]);
  });

  it("角色：发起人 / 没关系的人", async () => {
    expect(await bookRole("room-book", "alice")).toBe("owner");
    expect(await bookRole("room-book", "bob")).toBeNull();
    expect(await canWriteBook("room-book", "bob")).toBe(false);
    expect(await bookRole("room-book", null)).toBeNull();
  });

  it("接受共创邀请 → 共同拥有：能写、进书库、能围观", async () => {
    const invite = await createBookInvite({ bookId: "room-book", createdBy: "alice" });
    expect(await acceptBookInvite(invite.token, "bob")).toEqual({ bookId: "room-book", role: "co_creator" });
    expect(await canWriteBook("room-book", "bob")).toBe(true);
    expect(await canSpectateBook("room-book", "bob")).toBe(true);
    expect((await listBookRows("bob")).map((b) => b.id)).toEqual(["room-book"]);
    expect((await listBookListPage("bob"))[0]).toMatchObject({ id: "room-book", role: "co_creator" });
    expect((await listBookListPage("alice"))[0]).toMatchObject({ id: "room-book", role: "owner" });
    expect((await listBookMembers("room-book")).map((m) => [m.userId, m.role])).toEqual([["alice", "owner"], ["bob", "co_creator"]]);
  });

  it("共创者也能继续邀请；围观者只读、不能发邀请", async () => {
    await acceptBookInvite((await createBookInvite({ bookId: "room-book", createdBy: "alice" })).token, "bob");
    const viewerInvite = await createBookInvite({ bookId: "room-book", createdBy: "bob", role: "viewer" });
    await acceptBookInvite(viewerInvite.token, "carol");
    expect(await bookRole("room-book", "carol")).toBe("viewer");
    expect(await canWriteBook("room-book", "carol")).toBe(false);
    expect(await canSpectateBook("room-book", "carol")).toBe(true);
    await expect(createBookInvite({ bookId: "room-book", createdBy: "carol" })).rejects.toThrow(/发起人或共创者/u);
    await expect(createBookInvite({ bookId: "room-book", createdBy: "mallory" })).rejects.toThrow(/发起人或共创者/u);
  });

  it("发起人接自己的邀请不降级；过期 / 撤销的邀请无效", async () => {
    const invite = await createBookInvite({ bookId: "room-book", createdBy: "alice" });
    expect(await acceptBookInvite(invite.token, "alice")).toEqual({ bookId: "room-book", role: "owner" });
    const expired = await createBookInvite({ bookId: "room-book", createdBy: "alice", ttlMs: -1000 });
    expect(await readBookInvite(expired.token)).toBeNull();
    expect(await acceptBookInvite(expired.token, "bob")).toBeNull();
    expect(await revokeBookInvite("room-book", invite.token)).toBe(true);
    expect(await acceptBookInvite(invite.token, "bob")).toBeNull();
    expect(await readBookInvite("not-a-token")).toBeNull();
  });

  it("退出 / 移除后就没关系了；发起人移不掉", async () => {
    await acceptBookInvite((await createBookInvite({ bookId: "room-book", createdBy: "alice" })).token, "bob");
    expect(await removeBookMember("room-book", "bob")).toBe(true);
    expect(await bookRole("room-book", "bob")).toBeNull();
    expect(await removeBookMember("room-book", "alice")).toBe(false);
    expect(await bookRole("room-book", "alice")).toBe("owner");
  });
});
