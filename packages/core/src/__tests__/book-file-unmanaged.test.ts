/**
 * 未纳入记忆源的书（memory_source_version=0，新书默认如此）写书内文件必须真的落对象存储。
 *
 * 回归：1426a5ae7 把对象上传挪到事务外时只覆盖了"写前已纳管"的书，未纳管的书两个分支都不进，
 * 章节与设定文件被静默丢弃、也不报错。原有用例写文件都带 memorySources: true，没测到这条路。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { __setS3ForTest } from "../db/source-store.js";
import { putBookFile, putBookFileBytes, readBook, readBookFile, readBookFileBytes, saveBook } from "../db/book-store.js";
import { fakeS3 } from "./helpers/fake-s3.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

describeDb("未纳管的书写书内文件", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("book_file_unmanaged"); });
  beforeEach(async () => { await pg.truncateAll(); __setS3ForTest(fakeS3() as never); });
  afterAll(async () => { __setS3ForTest(null); await pg?.cleanup(); });

  it("有书主、版本 0：章节正文与设定写进去读得回来", async () => {
    await saveBook({ id: "plain-book", title: "新书" }, "owner-1");
    expect((await pg.pool.query("SELECT memory_source_version FROM book WHERE slug='plain-book'")).rows[0].memory_source_version).toBe(0);
    await putBookFile("plain-book", "chapters/0001_开端.md", "# 第一章\n正文");
    await putBookFile("plain-book", "story/outline/story_frame.md", "框架");
    expect(await readBookFile("plain-book", "chapters/0001_开端.md")).toBe("# 第一章\n正文");
    expect(await readBookFile("plain-book", "story/outline/story_frame.md")).toBe("框架");
    expect((await readBook("plain-book"))?.ownerUserId).toBe("owner-1");
  });

  it("无主的老书：同样写得进", async () => {
    await saveBook({ id: "orphan-book", title: "老书" }, null);
    await putBookFileBytes("orphan-book", "exports/a.epub", new Uint8Array([1, 2, 3]));
    expect([...(await readBookFileBytes("orphan-book", "exports/a.epub")) ?? []]).toEqual([1, 2, 3]);
  });
});
