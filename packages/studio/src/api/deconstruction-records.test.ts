import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "../../../core/src/__tests__/helpers/pg-catalog-schema.js";
import { beginDeconstruction, failDeconstruction, queryStrict } from "@skoob/core/db";
import { manageDeconstructionRecord, hasManagedDeconstruction, listManagedDeconstructionRecords, readDeconstructionRecordActions } from "./deconstruction-records.js";
import { __setS3ForTest } from "../../../core/src/db/source-store.js";
import { fakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";

import { runAsUser } from "./auth-context.js";
vi.mock("@skoob/core/db", async original => {
  const db = await original<typeof import("@skoob/core/db")>();
  return { ...db, queryStrict: vi.fn(db.queryStrict) };
});
let pg: PgCatalogSchema;
beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("record_delete"); }, 60_000);
beforeEach(async () => { if (pg) await pg.truncateAll(); __setS3ForTest(null); });
afterAll(async () => { if (pg) await pg.cleanup(); });
const actor = { userId: "record-owner", admin: false };
const cleanup = vi.fn(async () => undefined);
const deps = { claim: async () => ({ release: async () => undefined }), cleanupSource: cleanup };
async function fixture(slug = "record-one") {
  await beginDeconstruction({ slug, title: "同名书" });
  await failDeconstruction({ slug, stage: "opening", reason: "test upstream failure" });
  await pg.pool.query("UPDATE asset SET creator_user_id=$1 WHERE slug=$2", [actor.userId, slug]);
}

describe.skipIf(!hasCatalogDatabase)("deconstruction record management", () => {
  it("only its owner or an authenticated admin can delete a task", async () => {
    await fixture();
    await expect(manageDeconstructionRecord("record-one", "trash", { userId: "other", admin: false }, deps)).rejects.toMatchObject({ status: 404 });
    await manageDeconstructionRecord("record-one", "trash", { userId: "operator", admin: true }, deps);
    expect((await pg.pool.query("SELECT deleted_at FROM deconstruction_record_lifecycle")).rows[0].deleted_at).toBeTruthy();
    await expect(manageDeconstructionRecord("record-one", "restore", { userId: "other", admin: false }, deps)).rejects.toMatchObject({ status: 404 });
    await manageDeconstructionRecord("record-one", "restore", actor, deps);
    expect((await pg.pool.query("SELECT deleted_at FROM deconstruction_record_lifecycle")).rows[0].deleted_at).toBeNull();
  });
  it("historical completion prevents permanent deletion even if the last status is failed", async () => {
    await fixture();
    await pg.pool.query("UPDATE book_catalog SET deconstructed_at=now() WHERE slug='record-one'");
    await expect(manageDeconstructionRecord("record-one", "purge", actor, deps)).rejects.toMatchObject({ status: 409 });
    await manageDeconstructionRecord("record-one", "trash", actor, deps);
    expect((await pg.pool.query("SELECT deconstructed_at FROM book_catalog")).rows[0].deconstructed_at).toBeTruthy();
  });
  it("deletes only the selected task and personal link, preserving asset content and other subscriptions", async () => {
    await fixture(); await fixture("record-two");
    const { id } = (await pg.pool.query("SELECT id FROM asset WHERE slug='record-one'")).rows[0];
    await pg.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'skill.md','preserved knowledge')", [id]);
    await pg.pool.query("INSERT INTO user_asset_subscription(user_id,asset_id,source) VALUES($1,$2,'user'),('other',$2,'user')", [actor.userId, id]);
    await manageDeconstructionRecord("record-one", "purge", actor, deps);
    expect((await pg.pool.query("SELECT slug FROM book_catalog")).rows.map(r => r.slug)).toEqual(["record-two"]);
    expect((await pg.pool.query("SELECT content FROM asset_content WHERE asset_id=$1", [id])).rows[0].content).toBe("preserved knowledge");
    expect((await pg.pool.query("SELECT user_id FROM user_asset_subscription WHERE asset_id=$1", [id])).rows.map(r => r.user_id)).toEqual(["other"]);
    expect((await pg.pool.query("SELECT creator_user_id,visibility FROM asset WHERE id=$1", [id])).rows[0]).toMatchObject({ creator_user_id: null, visibility: "private" });
    expect((await pg.pool.query("SELECT owner_user_id,purge_state FROM deconstruction_record_lifecycle WHERE slug='record-one'")).rows[0]).toMatchObject({ owner_user_id: null, purge_state: "done" });
    expect(await hasManagedDeconstruction("record-one")).toBe(true);
  });
  it("does not delete while the worker still holds the execution lock", async () => {
    await fixture();
    await expect(manageDeconstructionRecord("record-one", "trash", actor, { ...deps, claim: async () => null })).rejects.toMatchObject({ status: 409 });
    expect((await pg.pool.query("SELECT * FROM deconstruction_record_lifecycle")).rows).toHaveLength(0);
  });
  it("keeps a failed cleanup resumable and never reports physical deletion as successful", async () => {
    await fixture();
    const failing = { ...deps, cleanupSource: async () => { throw new Error("storage offline"); } };
    await expect(manageDeconstructionRecord("record-one", "purge", actor, failing)).rejects.toThrow("storage offline");
    expect((await pg.pool.query("SELECT purge_state FROM deconstruction_record_lifecycle")).rows[0].purge_state).toBe("deleting");
    expect((await pg.pool.query("SELECT slug FROM book_catalog")).rows).toHaveLength(1);
    await expect(manageDeconstructionRecord("record-one", "restore", actor, deps)).rejects.toMatchObject({ status: 409 });
    await manageDeconstructionRecord("record-one", "purge", actor, deps);
    expect((await pg.pool.query("SELECT slug FROM book_catalog")).rows).toHaveLength(0);
  });
  it("removes exclusive originals and private task metadata but keeps derived assets", async () => {
    await fixture();
    await pg.pool.query(`INSERT INTO tianwang_source(source_id,title,author,source_encoding,original_sha256,canonical_sha256,original_file_name,owner_user_id)
      VALUES('record-one','同名书','author','utf-8','original','canonical','novel.txt',$1)`, [actor.userId]);
    const s3 = fakeS3(); __setS3ForTest(s3 as never);
    const prefix = "tianwang/sources/record-one/";
    const privateFiles = ["original/novel.txt", "canonical/source.txt", "analysis-book/chapters/1.md", "analysis-book/deconstruction-scope.json", "analysis-book/general-source-trace.json"];
    for (const file of [...privateFiles, "analysis-book/story/outline/volume_map.md"]) s3.store.set(prefix + file, new TextEncoder().encode("test"));
    s3.store.set("tianwang/sources/record-two/original/novel.txt", new Uint8Array([1]));
    await manageDeconstructionRecord("record-one", "purge", actor, { claim: deps.claim });
    for (const file of privateFiles) expect(s3.store.has(prefix + file)).toBe(false);
    expect(s3.store.has(prefix + "analysis-book/story/outline/volume_map.md")).toBe(true);
    expect(s3.store.has("tianwang/sources/record-two/original/novel.txt")).toBe(true);
    expect((await pg.pool.query("SELECT source_revision FROM deconstruction_asset_origin")).rows[0].source_revision).toBe("canonical");
  });
  it("S3 partial errors retain the source registration for a retry", async () => {
    await fixture();
    await pg.pool.query(`INSERT INTO tianwang_source(source_id,title,author,source_encoding,original_sha256,canonical_sha256,original_file_name,owner_user_id)
      VALUES('record-one','同名书','author','utf-8','original','canonical','novel.txt',$1)`, [actor.userId]);
    const s3 = fakeS3();
    const send = s3.send;
    __setS3ForTest({ send: async (command: Parameters<typeof send>[0]) => command.constructor.name === "DeleteObjectsCommand" ? { Errors: [{ Code: "AccessDenied" }] } : send(command) } as never);
    s3.store.set("tianwang/sources/record-one/original/novel.txt", new Uint8Array([1]));
    await expect(manageDeconstructionRecord("record-one", "purge", actor, { claim: deps.claim })).rejects.toThrow("部分原文删除失败");
    expect((await pg.pool.query("SELECT source_id FROM tianwang_source")).rows).toHaveLength(1);
    expect((await pg.pool.query("SELECT purge_state FROM deconstruction_record_lifecycle")).rows[0].purge_state).toBe("deleting");
  });
});

it.skipIf(!hasCatalogDatabase)("retains deletion protection without turning a ten-chapter receipt into a completed public book", async () => {
  await fixture();
  await pg.pool.query(`UPDATE book_catalog SET stage='profiling',deconstruction_status='in_progress',
    failed_stage=NULL,failed_reason=NULL,book_chapters=364,scope_chapters=10,paused_at=now(),deconstructed_at=now() WHERE slug='record-one'`);
  const { records: [record] } = await runAsUser(actor.userId, () => listManagedDeconstructionRecords(actor.userId, false));
  expect(record).toMatchObject({ hasCompleted: false, status: "running", paused: true, percent: 3 });
  expect(record).not.toHaveProperty("canPublish");
  expect(record).not.toHaveProperty("canDeletePermanently");
  expect(await readDeconstructionRecordActions(actor.userId, "record-one")).toMatchObject({ canPublish: false, canDeletePermanently: false });
  await expect(readDeconstructionRecordActions("other", "record-one")).rejects.toMatchObject({ status: 404 });
});

it.skipIf(!hasCatalogDatabase)("returns all owned task records without loading asset, audit or reward data", async () => {
  for (let index = 0; index < 23; index++) {
    await fixture(`record-${index}`);
    await pg.pool.query("UPDATE book_catalog SET title=$2 WHERE slug=$1", [`record-${index}`, `测试书 ${index}`]);
  }
  await pg.pool.query("INSERT INTO deconstruction_record_lifecycle(slug,owner_user_id,deleted_at) VALUES('record-22',$1,now())", [actor.userId]);
  await pg.pool.query("UPDATE asset SET creator_user_id='another-owner' WHERE slug='record-21'");
  const list = (deleted = false) => runAsUser(actor.userId, () => listManagedDeconstructionRecords(actor.userId, deleted));
  vi.mocked(queryStrict).mockClear();
  const result = await list();
  expect(queryStrict).toHaveBeenCalledTimes(1);
  const sql = vi.mocked(queryStrict).mock.calls[0]![0];
  expect(sql).not.toMatch(/audit_report|asset_version|predefined_book|SELECT bc\.\*|LIMIT/iu);
  expect(result.records).toHaveLength(21);
  expect(result).not.toHaveProperty("nextCursor");
  expect(result.records.map(row => row.slug)).toEqual(Array.from({ length: 21 }, (_, index) => `record-${20-index}`));
  expect(result.records[0]!.id).toMatch(/^\d+$/u);
  for (const field of ["failedReason", "auditReport", "bounty", "public", "canPublish", "canDeletePermanently", "assets"]) {
    expect(result.records[0]).not.toHaveProperty(field);
  }
  await manageDeconstructionRecord(result.records[0]!.slug, "trash", actor, deps);
  expect((await list(true)).records.map(row => row.slug)).toEqual(["record-22", "record-20"]);
});
