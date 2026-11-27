import type { Hono } from "hono";
import { z } from "zod";
import { deconstructionCatalogCompletedSql, queryStrict } from "@skoob/core/db";

const HashInput = z.object({ sha256: z.string().regex(/^[a-f\d]{64}$/iu).transform(value => value.toLowerCase()) }).strict();
const MatchInput = z.union([z.object({ filename: z.string().trim().min(1).max(512) }).strict(), HashInput]);

/** Public discovery only: never creates a source, task, purchase or personal binding. */
export async function findPublicDeconstructionTemplates(sha256: string) {
  return findPublicTemplates("original_sha256", HashInput.parse({ sha256 }).sha256);
}

/** Filename matches are suggestions, not claims that two files have identical contents. */
export async function findPublicDeconstructionCandidates(filename: string) {
  const stem = filename.replace(/^.*[/\\]/u, "").replace(/\.(?:txt|md|epub|pdf|docx?)$/iu, "").trim();
  const title = stem.match(/《([^》]+)》/u)?.[1] ?? stem;
  return findPublicTemplates("title", title);
}

async function findPublicTemplates(field: "original_sha256" | "title", value: string) {
  const sources = await queryStrict<{ source_id: string; canonical_sha256: string; chapter_count: number | null }>(
    `SELECT source_id,canonical_sha256,chapter_count FROM tianwang_source WHERE ${field}=$1`, [value],
  );
  if (!sources.length) return [];
  const sourceById = new Map(sources.map(row => [row.source_id, row]));
  const catalog = (await queryStrict<{ slug: string; asset_id: string; book_chapters: number }>(
    `SELECT slug,asset_id,book_chapters FROM book_catalog bc WHERE slug=ANY($1::text[]) AND ${deconstructionCatalogCompletedSql('bc')}`,
    [sources.map(row => row.source_id)],
  )).filter(row => sourceById.get(row.slug)?.chapter_count == null
    || Number(sourceById.get(row.slug)!.chapter_count) === Number(row.book_chapters));
  if (!catalog.length) return [];
  const assets = await queryStrict<{ id: string; slug: string; title: string }>(
    `SELECT id,slug,title FROM asset WHERE id=ANY($1::bigint[]) AND type='book'
      AND visibility='public' AND review_status='approved' AND lifecycle='ready' ORDER BY slug`,
    [catalog.map(row => row.asset_id).filter(Boolean)],
  );
  const purging = new Set((await queryStrict<{ slug: string }>(
    "SELECT slug FROM deconstruction_record_lifecycle WHERE slug=ANY($1::text[]) AND purge_state IS NOT NULL",
    [catalog.map(row => row.slug)],
  )).map(row => row.slug));
  const revisions = new Map(catalog.filter(row => !purging.has(row.slug)).map(row => [String(row.asset_id),
    sourceById.get(row.slug)!.canonical_sha256]));
  return assets.filter(row => revisions.has(String(row.id))).map(row => ({ slug: row.slug, title: row.title,
    revision: revisions.get(String(row.id))!, href: `/create?tianmo=book&template=${encodeURIComponent(row.slug)}` }));
}

export function registerDeconstructionTemplateMatchRoute(app: Hono) {
  app.post("/api/v1/deconstruction-template-match", async c => {
    c.header("Cache-Control", "private, no-store");
    const parsed = MatchInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: "INVALID_SOURCE_QUERY", message: "请提供书籍文件名。" } }, 400);
    return c.json({ templates: "filename" in parsed.data
      ? await findPublicDeconstructionCandidates(parsed.data.filename)
      : await findPublicDeconstructionTemplates(parsed.data.sha256) });
  });
}
