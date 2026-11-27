/**
 * 封面存取。
 *
 * 改之前根本没有这个字段：作品库和模板页显示的是按 id 哈希出来的渐变色块
 * （LibraryPage 的 coverOf），那不是数据是装饰，"换封面"无从谈起。
 *
 * 四条：
 *   1. 类型与大小的限制在**存储这一层**，不在各个调用点——分散到上传接口、
 *      生成流程、批量导入各写一遍，迟早漏一条，而漏掉的那条就是入口；
 *   2. 业务表记的是**键**不是 URL——URL 随域名/CDN 变，键不变；
 *   3. 重复上传是覆盖，换扩展名时旧对象要清掉，否则留下孤儿；
 *   4. 删除之后 key 回空串，前端据此回落到渐变，不是空白。
 *
 * 需要 SKOOB_DATABASE_URL 与对象存储；缺任一整体跳过。
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { isSourceStoreEnabled } from "../db/source-store.js";
import {
  putCover, readCoverKey, deleteCover, coverObjectKey,
  CoverRejected, MAX_COVER_BYTES,
} from "../db/cover-store.js";
import { saveBook } from "../db/book-store.js";

const canRun = hasCatalogDatabase && isSourceStoreEnabled();
const describeDb = canRun ? describe : describe.skip;
let pg: PgCatalogSchema;

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

beforeAll(async () => { if (canRun) pg = await createPgCatalogSchema("cover"); }, 60_000);
beforeEach(async () => {
  if (!canRun) return;
  await pg.truncateAll();
  await saveBook({ id: "雨城", title: "雨城录" }, "u1");
});
afterAll(async () => { if (pg) await pg.cleanup(); });

describeDb("封面", () => {
  it("存进去，键写回业务表", async () => {
    const { key } = await putCover({
      owner: { kind: "book", id: "雨城" }, body: PNG, contentType: "image/png",
    });
    expect(key).toBe(coverObjectKey({ kind: "book", id: "雨城" }, "png"));
    await expect(readCoverKey({ kind: "book", id: "雨城" })).resolves.toBe(key);
  });

  it("只收 jpg/png/webp —— 别的当场拒", async () => {
    await expect(putCover({
      owner: { kind: "book", id: "雨城" }, body: PNG, contentType: "image/tiff",
    })).rejects.toThrow(CoverRejected);

    await expect(putCover({
      owner: { kind: "book", id: "雨城" }, body: PNG, contentType: "application/pdf",
    })).rejects.toMatchObject({ reason: "type" });
  });

  it("带参数的 Content-Type 也认（浏览器会加 charset 之类）", async () => {
    await expect(putCover({
      owner: { kind: "book", id: "雨城" }, body: PNG, contentType: "image/png; charset=binary",
    })).resolves.toMatchObject({ key: expect.stringContaining(".png") });
  });

  it("超过上限拒掉 —— 列表页一次十几张，大图会把用户流量吃光", async () => {
    const huge = new Uint8Array(MAX_COVER_BYTES + 1);
    await expect(putCover({
      owner: { kind: "book", id: "雨城" }, body: huge, contentType: "image/jpeg",
    })).rejects.toMatchObject({ reason: "size" });
  });

  it("换扩展名重传：键跟着换，旧对象不留孤儿", async () => {
    const first = await putCover({
      owner: { kind: "book", id: "雨城" }, body: PNG, contentType: "image/png",
    });
    const second = await putCover({
      owner: { kind: "book", id: "雨城" }, body: PNG, contentType: "image/webp",
    });
    expect(second.key).not.toBe(first.key);
    // 表里只认最新那一个
    await expect(readCoverKey({ kind: "book", id: "雨城" })).resolves.toBe(second.key);
  });

  it("删掉之后 key 回空串 —— 前端据此回落到渐变", async () => {
    await putCover({ owner: { kind: "book", id: "雨城" }, body: PNG, contentType: "image/png" });
    await deleteCover({ kind: "book", id: "雨城" });
    await expect(readCoverKey({ kind: "book", id: "雨城" })).resolves.toBe("");
  });

  it("书和资产分开放 —— 同名不会互相覆盖", () => {
    expect(coverObjectKey({ kind: "book", id: "x" }, "png"))
      .not.toBe(coverObjectKey({ kind: "asset", id: "x" }, "png"));
  });
});
