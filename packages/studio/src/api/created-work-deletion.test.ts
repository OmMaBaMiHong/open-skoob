import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "../../../core/src/__tests__/helpers/pg-catalog-schema.js";
import { PgWorkflowEventStore } from "@skoob/core";
import * as books from "@skoob/core/db";
import { __setS3ForTest } from "../../../core/src/db/source-store.js";
import { fakeS3, type FakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";
import { deleteCreatedWork } from "./created-work-deletion.js";

let pg: PgCatalogSchema;
let storage: FakeS3;
const graph = vi.fn(async () => undefined);
const cfg = { id: "work-one", title: "测试作品", creationMode: "guided", creationLoop: { loopId: "creation-work-one", status: "paused" }, tianyanGraphId: "work-one" };
const chapter = { number: 1, title: "第一章", status: "draft", wordCount: 3, objectPath: "chapters/0001.md", contentSha256: "", meta: {} };
beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("work_delete"); }, 60_000);
beforeEach(async () => { if (pg) await pg.truncateAll(); storage = fakeS3(); __setS3ForTest(storage as never); graph.mockReset(); graph.mockResolvedValue(undefined); });
afterAll(async () => { __setS3ForTest(null); if (pg) await pg.cleanup(); });
async function fixture() {
  await books.saveBook(cfg, "owner");
  await books.saveBook({ id: "other-work", title: "其他作品" }, "other");
  await books.upsertChapter(cfg.id, chapter);
  await pg.pool.query("INSERT INTO workflow_streams(workflow_id,version,book_id,status) VALUES('creation-work-one',1,'work-one','paused')");
  await pg.pool.query("INSERT INTO asset(type,slug,title,creator_user_id) VALUES('book','work-one','测试作品','owner'),('skill','mother-template','母本模板','other')");
  const assets = (await pg.pool.query("SELECT id,slug FROM asset")).rows;
  const work = assets.find(a => a.slug === cfg.id).id, mother = assets.find(a => a.slug === "mother-template").id;
  await pg.pool.query("INSERT INTO book_source_template(book_asset_id,template_asset_id) VALUES($1,$2)", [work, mother]);
  await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'test.md','own'),($2,'test.md','mother')", [work, mother]);
  await pg.pool.query("INSERT INTO book_prompt_selection(book_id,slot,selection) VALUES('work-one','worldview',jsonb_build_object('assetId',$1::text))", [mother]);
  await pg.pool.query("INSERT INTO agent(uid,name,origin) VALUES('own-role','原创角色','book:work-one'),('shared-role','共享角色','user')");
  await pg.pool.query("INSERT INTO agent_book(agent_id,book_id) SELECT id,'work-one' FROM agent");
  await pg.pool.query("INSERT INTO decon_share_token(token,asset_id,slug,source) VALUES('test-share',0,'work-one','book')");
  const session = (await pg.pool.query("INSERT INTO chat_session(book_id,uid,kind,title) VALUES('work-one','test-room','custom','群聊') RETURNING id")).rows[0].id;
  await pg.pool.query("INSERT INTO chat_message(session_id,seq,sender_kind,sender_name,content) VALUES($1,1,'user','owner','private')", [session]);
  for (const key of ["books/work-one/chapters/0001.md", "books/other-work/keep.md", "manuscripts/work-one/old/body.md", "workflow-artifacts/creation-work-one/intent/intent.json", "tianwang/sources/mother/original.txt"]) storage.store.set(key, new Uint8Array([1]));
}

describe.skipIf(!hasCatalogDatabase)("created work permanent deletion", () => {
  it("physically removes only this work and its dependent data, retaining mother templates and another book", async () => {
    await fixture();
    await deleteCreatedWork(cfg.id, "owner", graph);
    expect(await books.readBook(cfg.id)).toBeNull();
    expect(await books.readBook("other-work")).not.toBeNull();
    for (const table of ["book_chapter", "book_prompt_selection", "chat_session", "chat_message", "agent_book", "workflow_streams", "book_source_template", "decon_share_token"]) {
      expect((await pg.pool.query(`SELECT * FROM ${table}`)).rows, table).toHaveLength(0);
    }
    expect((await pg.pool.query("SELECT slug FROM asset")).rows).toEqual([{ slug: "mother-template" }]);
    expect((await pg.pool.query("SELECT content FROM asset_content")).rows).toEqual([{ content: "mother" }]);
    expect((await pg.pool.query("SELECT uid FROM agent")).rows).toEqual([{ uid: "shared-role" }]);
    expect([...storage.store.keys()].sort()).toEqual(["books/other-work/keep.md", "tianwang/sources/mother/original.txt"]);
    expect(graph).toHaveBeenCalledWith(cfg.id, false);
    expect((await pg.pool.query("SELECT slug FROM book_deletion")).rows).toEqual([{ slug: cfg.id }]);
  });
  it("keeps the source record, original and shared graph when a mother has the same ID", async () => {
    await fixture();
    await pg.pool.query("INSERT INTO book_catalog(slug,title) VALUES('work-one','母本原书')");
    await pg.pool.query(`INSERT INTO tianwang_source(source_id,title,author,source_encoding,original_sha256,canonical_sha256,original_file_name)
      VALUES('work-one','母本原书','作者','utf-8','original','canonical','novel.txt')`);
    storage.store.set("tianwang/sources/work-one/original.txt", new Uint8Array([2]));
    await deleteCreatedWork(cfg.id, "owner", graph);
    expect(await books.readBook(cfg.id)).toBeNull();
    expect((await pg.pool.query("SELECT title FROM book_catalog")).rows[0].title).toBe("母本原书");
    expect((await pg.pool.query("SELECT original_sha256 FROM tianwang_source")).rows[0].original_sha256).toBe("original");
    expect(storage.store.has("tianwang/sources/work-one/original.txt")).toBe(true);
    expect(graph).toHaveBeenCalledWith(cfg.id, true);
    expect((await pg.pool.query("SELECT content FROM asset_content ORDER BY content")).rows).toHaveLength(2);
  });
  it("rejects foreign, anonymous and executing work before deleting or fencing anything", async () => {
    await fixture();
    await expect(deleteCreatedWork(cfg.id, "other", graph)).rejects.toMatchObject({ status: 404 });
    await expect(deleteCreatedWork(cfg.id, null, graph)).rejects.toMatchObject({ status: 401 });
    await pg.pool.query("INSERT INTO workflow_leases(workflow_id,owner_id,lease_expires_at) VALUES('creation-work-one','worker',$1)", [Date.now() + 60_000]);
    await expect(deleteCreatedWork(cfg.id, "owner", graph)).rejects.toMatchObject({ status: 409 });
    expect(graph).not.toHaveBeenCalled();
    expect((await pg.pool.query("SELECT * FROM book_deletion")).rows).toHaveLength(0);
    expect(storage.store.has("books/work-one/chapters/0001.md")).toBe(true);
  });
  it("retains the row for retry on graph failure and fences stale config, chapters, files, assets and workflow claims", async () => {
    await fixture(); graph.mockRejectedValueOnce(new Error("graph offline"));
    await expect(deleteCreatedWork(cfg.id, "owner", graph)).rejects.toThrow("graph offline");
    expect(await books.readBook(cfg.id)).not.toBeNull();
    await expect(books.saveBook(cfg, "owner")).rejects.toThrow("已删除");
    await expect(books.upsertChapter(cfg.id, chapter)).rejects.toThrow("已删除");
    await expect(books.replaceChapters(cfg.id, [chapter])).rejects.toThrow("已删除");
    await expect(books.putBookFile(cfg.id, "story/late.md", "late")).rejects.toThrow("已删除");
    await expect(pg.pool.query("INSERT INTO asset(type,slug,title) VALUES('book','work-one','late')")).rejects.toThrow("BOOK_DELETED");
    await expect(pg.pool.query("INSERT INTO agent(uid,name,origin) VALUES('late','late','book:work-one')")).rejects.toThrow("BOOK_DELETED");
    expect(await new PgWorkflowEventStore({ pool: pg.pool }).claim("creation-work-one", "worker", 1000)).toBe(false);
    await deleteCreatedWork(cfg.id, "owner", graph);
    expect(await books.readBook(cfg.id)).toBeNull();
    await expect(books.saveBook(cfg, "owner")).rejects.toThrow("已删除");
  });
  it("requires consensus even if another public entry point calls the shared service", async () => {
    await fixture();
    await pg.pool.query("INSERT INTO book_member(book_id,user_id,role) VALUES('work-one','writer','co_creator')");
    await expect(deleteCreatedWork(cfg.id, "owner", graph)).rejects.toMatchObject({ status: 409, code: "CONSENSUS_REQUIRED" });
    await expect(deleteCreatedWork(cfg.id, "writer", graph)).rejects.toMatchObject({ status: 409, code: "CONSENSUS_REQUIRED" });
    expect(graph).not.toHaveBeenCalled();
    await pg.pool.query("INSERT INTO book_consensus_request(book_id,action,requested_by,status,expires_at) VALUES('work-one','delete_book','owner','executed',now())");
    await deleteCreatedWork(cfg.id, "writer", graph);
    expect(await books.readBook(cfg.id)).toBeNull();
    expect((await pg.pool.query("SELECT * FROM book_member")).rows).toHaveLength(0);
  });
  it("rejects writing, simulation and initialization locks and retains shared cover objects", async () => {
    await fixture();
    await pg.pool.query("INSERT INTO book_write_lock(book_id,token,holder) VALUES('work-one','test','test')");
    await expect(deleteCreatedWork(cfg.id, "owner", graph)).rejects.toMatchObject({ status: 409 });
    await pg.pool.query("DELETE FROM book_write_lock");
    await pg.pool.query("INSERT INTO tianyan_run(run_id,book_id,status) VALUES('test','work-one','running')");
    await expect(deleteCreatedWork(cfg.id, "owner", graph)).rejects.toMatchObject({ status: 409 });
    // Old API processes can leave a running history row after a restart; it is not a live task.
    await pg.pool.query("UPDATE tianyan_run SET updated_at=now()-interval '1 year'");
    const initialization = await pg.pool.connect();
    try {
      await initialization.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [`book-content:${cfg.id}`]);
      await expect(deleteCreatedWork(cfg.id, "owner", graph)).rejects.toMatchObject({ status: 409 });
      await initialization.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [`book-content:${cfg.id}`]);
      await initialization.query("SELECT pg_advisory_lock(hashtext('skoob:general-creation'),hashtext('creation-work-one'))");
      await expect(deleteCreatedWork(cfg.id, "owner", graph)).rejects.toMatchObject({ status: 409 });
    } finally { await initialization.query("SELECT pg_advisory_unlock(hashtext('skoob:general-creation'),hashtext('creation-work-one'))"); initialization.release(); }
    storage.store.set("covers/shared.png", new Uint8Array([1]));
    await pg.pool.query("UPDATE book SET cover_key='covers/shared.png'");
    await deleteCreatedWork(cfg.id, "owner", graph);
    expect(storage.store.has("covers/shared.png")).toBe(true);
  });
  it("removes a cover referenced only by the work's own expert asset and role", async () => {
    await fixture();
    await pg.pool.query("INSERT INTO book_write_lock(book_id,token,holder,heartbeat_at) VALUES('work-one','expired','test',now()-interval '1 year')");
    storage.store.set("covers/own.png", new Uint8Array([1]));
    await pg.pool.query("UPDATE book SET cover_key='covers/own.png' WHERE slug='work-one'");
    await pg.pool.query("UPDATE asset SET cover_key='covers/own.png' WHERE slug='work-one'");
    await pg.pool.query("UPDATE agent SET cover_key='covers/own.png' WHERE origin='book:work-one'");
    await deleteCreatedWork(cfg.id, "owner", graph);
    expect(storage.store.has("covers/own.png")).toBe(false);
    expect((await pg.pool.query("SELECT 1 FROM book_write_lock WHERE book_id='work-one'")).rowCount).toBe(0);
  });
  it("never accepts partial S3 deletion or missing storage as success", async () => {
    await fixture();
    vi.mocked(storage.send).mockImplementationOnce(async () => ({ Contents: [] }));
    vi.mocked(storage.send).mockImplementationOnce(async () => ({ Contents: [] }));
    vi.mocked(storage.send).mockImplementationOnce(async () => ({ Contents: [{ Key: "books/work-one/chapters/0001.md" }] }));
    vi.mocked(storage.send).mockImplementationOnce(async () => ({ Errors: [{ Code: "AccessDenied" }] }));
    await expect(deleteCreatedWork(cfg.id, "owner", graph)).rejects.toThrow("删除失败");
    expect(await books.readBook(cfg.id)).not.toBeNull();
    __setS3ForTest(null);
    await expect(deleteCreatedWork(cfg.id, "owner", graph)).rejects.toMatchObject({ status: 503 });
  });
});
