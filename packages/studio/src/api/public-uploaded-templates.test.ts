import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as db from "@skoob/core/db";
import { queryStrict, saveBook, syncUserFromSub2api } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { listPublicBookTemplates, publicUploadedTemplateGroup } from "./public-uploaded-templates.js";

let pg: PgCatalogSchema;
beforeAll(async () => {
  pg = await createPgCatalogSchema("template_terminal");
  await syncUserFromSub2api({ id: "writer" });
  for (const [slug, status, visibility] of [
    ["unfinished-private", "outlining", "private"], ["unfinished-public", "active", "public"],
    ["finished-private", "completed", "private"], ["finished-public", "completed", "public"],
  ]) {
    await saveBook({ id: slug, title: slug, status }, "writer");
    await queryStrict("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('book',$1,$1,'writer',$2)", [slug, visibility]);
  }
  await queryStrict("INSERT INTO asset(type,slug,title,visibility,author) VALUES('book','douluo_dalu','斗罗大陆','public','唐家三少')", []);
  // 预制判定走库（title/author 三处一致才算平台预制）。douluo_dalu 的 catalog 行只在生产库手工插过、
  // 不在任何迁移里——测试 schema 播不出来，fixture 自己插一条，自包含不依赖手工数据。
  await queryStrict("INSERT INTO book_catalog(slug,title,author,category,deconstruction_status,stage) VALUES('douluo_dalu','斗罗大陆','唐家三少','fixture_preset','preset','pending')", []);
  await queryStrict("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('book','orphan','orphan','writer','public')", []);
  for (const [slug, visibility, scope] of [["whole-public", "public", 10], ["whole-private", "private", 10], ["partial-public", "public", 2]] as const) {
    await queryStrict("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('book',$1,$1,'writer',$2)", [slug, visibility]);
    await queryStrict(`INSERT INTO book_catalog(slug,title,stage,deconstruction_status,graph_id,source_blob_key,agent_count,asset_id,
      book_chapters,scope_chapters,deconstructed_at,audit_report)
      SELECT slug,title,'ready','ready',slug,'fixture',1,id,10,$2,now(),'{"passed":true}' FROM asset WHERE slug=$1`, [slug, scope]);
  }
}, 60_000);
afterAll(async () => { await pg?.cleanup(); });

/*
 * 迁移 163/164 会给每个全新 schema 播下 16 本番茄预制书（公开、全平台可见是产品口径，
 * 见 163 注释「库里加书即上架」）——全局种子与本用例的精确断言无关，这里只比对
 * 自己造的 fixture 行，不和种子内容耦合。
 */
const FIXTURE_SLUGS = ["douluo_dalu", "finished-public", "whole-public"];
const own = (books: ReadonlyArray<{ slug: string }>) => books.filter(b => FIXTURE_SLUGS.includes(b.slug));

it("admits only platform presets or public whole-book results, never team rows or old ready flags", async () => {
  const books = own(await listPublicBookTemplates());
  expect(books.map(b => b.slug).sort()).toEqual(["douluo_dalu", "finished-public", "whole-public"]);
  expect(books.find(b => b.slug === "douluo_dalu")?.deconstruction_status).toBe("not_started");
  expect(books.filter(b => b.slug !== "douluo_dalu").every(b => b.deconstruction_status === "ready")).toBe(true);
  const group = await publicUploadedTemplateGroup(books, [], new Map(books.map(b => [b.slug, b.deconstruction_status])));
  expect(group[0].books.find(b => b.slug === "finished-public")?.deconstructionStatus).toBe("ready");
});

it("removes a published written result if its source book disappears and rejects forged preset identity", async () => {
  await queryStrict("DELETE FROM book WHERE slug='finished-public'", []);
  await queryStrict("UPDATE asset SET creator_user_id='writer' WHERE slug='douluo_dalu'", []);
  expect(own(await listPublicBookTemplates()).map(b => b.slug)).toEqual(["whole-public"]);
});

it("uses stored list status without reading audit receipts for the home catalog", async () => {
  const spy = vi.spyOn(db, "queryStrict");
  try {
    const books = own(await listPublicBookTemplates({ directory: true }));
    expect(books.map(book => book.slug)).toEqual(["whole-public"]);
    expect(spy.mock.calls[0][0]).not.toContain("audit_report");
    expect(spy.mock.calls[0][0]).not.toContain("asset_version");
    expect(spy.mock.calls[0][0]).not.toContain("tianwang_source");
  } finally { spy.mockRestore(); }
});
