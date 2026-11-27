import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { queryStrict } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { findPublicDeconstructionTemplates, registerDeconstructionTemplateMatchRoute } from "./deconstruction-template-match.js";

const HASH = "a".repeat(64);
describe("exact public deconstruction template matches", () => {
  let pg: PgCatalogSchema;
  beforeAll(async () => {
    pg = await createPgCatalogSchema("template_match");
    for (const slug of ["public", "private", "pending", "partial", "other-hash", "deleted", "purging", "unknown", "unfinished", "source-count-mismatch"]) {
      await queryStrict(`INSERT INTO tianwang_source(source_id,title,author,source_encoding,original_sha256,canonical_sha256,original_file_name,owner_user_id,chapter_count)
        VALUES($1,'同名小说','另一用户','utf-8',$2,$3,'private-name.txt','other-owner',10)`, [slug, slug === "other-hash" ? "b".repeat(64) : HASH, "c".repeat(64)]);
      const [asset] = await queryStrict<{ id: string }>(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status,lifecycle)
        VALUES('book',$1,'公开标题','other-owner',$2,$3,'ready') RETURNING id`, [slug, slug === "private" ? "private" : "public", slug === "pending" ? "pending" : "approved"]);
      await queryStrict(`INSERT INTO book_catalog(slug,title,stage,deconstruction_status,asset_id,graph_id,source_blob_key,book_chapters,scope_chapters)
        VALUES($1,'书目标题',$2,$3,$4,$1,'source/revision/',10,$5)`, [slug, slug === "unfinished" ? "chaptering" : "ready", slug === "unfinished" ? "in_progress" : "ready", asset!.id, slug === "partial" ? 2 : slug === "unknown" ? null : 10]);
    }
    await queryStrict(`UPDATE book_catalog SET deconstructed_at=now(),audit_report='{"passed":true}' WHERE slug<>'unfinished'`, []);
    await queryStrict("UPDATE tianwang_source SET chapter_count=11 WHERE source_id='source-count-mismatch'", []);
    await queryStrict("INSERT INTO deconstruction_record_lifecycle(slug,deleted_at,purge_state) VALUES('deleted',now(),NULL),('purging',now(),'deleting')", []);
  }, 60_000);
  afterAll(async () => { await pg.cleanup(); });

  it("returns only exact full public approved assets and exposes no original or owner information", async () => {
    expect(await findPublicDeconstructionTemplates(HASH)).toEqual(["deleted", "public"].map(slug => ({ slug, title: "公开标题", revision: "c".repeat(64), href: `/create?tianmo=book&template=${slug}` })));
    expect(await findPublicDeconstructionTemplates("d".repeat(64))).toEqual([]);
  });

  it("serves a read-only validated endpoint without creating personal associations", async () => {
    const app = new Hono(); registerDeconstructionTemplateMatchRoute(app);
    const before = (await queryStrict("SELECT * FROM asset ORDER BY id", []));
    const response = await app.request("/api/v1/deconstruction-template-match", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sha256: HASH }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ templates: [{ slug: "deleted" }, { slug: "public" }] });
    expect(await queryStrict("SELECT * FROM asset ORDER BY id", [])).toEqual(before);
    expect((await app.request("/api/v1/deconstruction-template-match", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sha256: "同名小说" }) })).status).toBe(400);
  });

  it("offers public same-title database candidates without requiring a file hash", async () => {
    const app = new Hono(); registerDeconstructionTemplateMatchRoute(app);
    const response = await app.request("/api/v1/deconstruction-template-match", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "《同名小说》.txt" }) });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.templates.map((item: { slug: string }) => item.slug)).toEqual(["deleted", "other-hash", "public"]);
    expect(JSON.stringify(result)).not.toMatch(/other-owner|private-name|original_sha256/);
  });
});
