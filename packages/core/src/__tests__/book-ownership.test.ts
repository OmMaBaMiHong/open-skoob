/**
 * 作品库与拆书目录按人。
 *
 * 这是多用户改造里最后一块没盖到的：前面把「存成全局文件」的东西都按人拆开了，
 * 却漏了「已经在库里、但查的时候不按人」。实测 book 表连归属列都没有，
 * listBookRows() 是 `SELECT *, slug AS id FROM book`——A 写的书，B 登录后全看得到；
 * 拆书目录那边 uploaded_by 早就在记了，只是查的时候没用上。
 *
 * 四条底线：
 *   1. 只看得到自己的书 / 自己的拆书过程；
 *   2. 单本读取也要校验归属——bookId 是书名派生的，猜得到，
 *      只在列表上过滤等于门没锁只是没挂牌子；
 *   3. 归属**只在第一次**写入，之后任何一次保存都不改——否则别人存一次
 *      就把书拿走了；
 *   4. 拿不到身份时返回空，而不是倒出所有人的数据。
 *
 * 需要 SKOOB_DATABASE_URL；缺了整体跳过。
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { saveBook, listBookRows, isBookOwner, readBook } from "../db/book-store.js";
import { upsertCatalogBook, listCatalog, catalogCounts } from "../db/book-catalog.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("ownership"); }, 60_000);
beforeEach(async () => { if (hasCatalogDatabase) await pg.truncateAll(); });
afterAll(async () => { if (pg) await pg.cleanup(); });

describeDb("作品库按人", () => {
  it("只列自己的书", async () => {
    await saveBook({ id: "书甲", title: "书甲" }, "u1");
    await saveBook({ id: "书乙", title: "书乙" }, "u2");

    expect((await listBookRows("u1")).map((b) => b.id)).toEqual(["书甲"]);
    expect((await listBookRows("u2")).map((b) => b.id)).toEqual(["书乙"]);
  });

  it("无主的书（历史数据）对谁都不显示", async () => {
    await saveBook({ id: "老书", title: "老书" });
    expect(await listBookRows("u1")).toEqual([]);
    expect(await listBookRows("u2")).toEqual([]);
    // 但书还在，等着认领
    await expect(readBook("老书")).resolves.toMatchObject({ id: "老书", ownerUserId: null });
  });

  it("拿不到身份 → 空列表，不倒出所有人的书", async () => {
    await saveBook({ id: "书甲", title: "书甲" }, "u1");
    expect(await listBookRows(null)).toEqual([]);
    expect(await listBookRows(undefined)).toEqual([]);
  });

  it("单本归属校验 —— bookId 猜得到，光过滤列表不够", async () => {
    await saveBook({ id: "书甲", title: "书甲" }, "u1");
    await expect(isBookOwner("书甲", "u1")).resolves.toBe(true);
    await expect(isBookOwner("书甲", "u2")).resolves.toBe(false);
    await expect(isBookOwner("书甲", null)).resolves.toBe(false);
  });

  it("归属只在第一次写入 —— 别人存一次不能把书拿走", async () => {
    await saveBook({ id: "书甲", title: "书甲" }, "u1");
    // u2 保存同一本（比如后台流程带着自己的身份跑过来）
    await saveBook({ id: "书甲", title: "书甲改了名" }, "u2");

    await expect(isBookOwner("书甲", "u1")).resolves.toBe(true);
    await expect(isBookOwner("书甲", "u2")).resolves.toBe(false);
    // 内容照常更新，只有归属不动
    await expect(readBook("书甲")).resolves.toMatchObject({ title: "书甲改了名" });
  });
});

describeDb("拆书目录按人", () => {
  const seed = (slug: string, uploadedBy: string) =>
    upsertCatalogBook({ slug, title: slug, uploadedBy });

  /*
   * 这条盯的是曾经的一个静默失败：upsertCatalogBook 默认 status='in_progress'，
   * 而新行 stage 默认 'pending'——这对组合违反 book_catalog_stage_consistent，
   * 约束报错被 query() 吞掉，于是**不传 status 调用它必定一行没进**，
   * 日志还显示「书目登记」成功。现在 stage 由 status 推出来，两列不会各说各的。
   */
  it("不传状态也要真的写进去（两列成对，不踩一致性约束）", async () => {
    expect(await upsertCatalogBook({ slug: "默认状态", title: "默认状态", uploadedBy: "u1" })).toBe(true);
    expect((await listCatalog({ uploadedBy: "u1" })).map((b) => b.slug)).toEqual(["默认状态"]);
  });

  /*
   * 登记书目只有这两个状态。ready / failed 是终态、各自还有硬约束
   * （ready 要图谱+母本+资产+专家数，failed 要写明失败在哪一关），
   * 由拆书流程置位——类型上就不让这里提。
   */
  it("登记能落的两个状态都真的写得进去", async () => {
    for (const status of ["not_started", "in_progress"] as const) {
      expect(
        await upsertCatalogBook({ slug: `s-${status}`, title: status, uploadedBy: "u9", status }),
        `status=${status} 写不进去——多半是 stage 没跟着一起给`,
      ).toBe(true);
    }
    expect((await listCatalog({ uploadedBy: "u9" })).length).toBe(2);
  });

  it("只列自己传上来拆的书", async () => {
    await seed("红楼", "u1");
    await seed("水浒", "u2");

    expect((await listCatalog({ uploadedBy: "u1" })).map((b) => b.slug)).toEqual(["红楼"]);
    expect((await listCatalog({ uploadedBy: "u2" })).map((b) => b.slug)).toEqual(["水浒"]);
  });

  it("计数与列表同口径", async () => {
    await seed("红楼", "u1");
    await seed("水浒", "u2");
    expect((await catalogCounts("u1")).total).toBe(1);
    expect((await catalogCounts("u2")).total).toBe(1);
  });

  it("拿不到身份 → 空，不倒出所有人的拆书过程", async () => {
    await seed("红楼", "u1");
    expect(await listCatalog({})).toEqual([]);
    expect((await catalogCounts(null)).total).toBe(0);
  });
});
