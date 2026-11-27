import type { Context, Hono } from "hono";
import { queryStrict, coverFilePath } from "@skoob/core/db";
import { identityOf } from "./auth-context.js";

interface CardRow {
  slug: string; name: string; asset_id: string; tags: string[]; graph_id: string | null;
  category_slug: string | null; cover_key: string; cover_url: string | null;
  status: string; bounty_amount: string;
}

/** Directory metadata never initializes an engine or loads a template body. */
export function registerTemplateCardRoutes(app: Hono) {
  app.get("/api/v1/agent-prototypes", async c => {
    const started = performance.now();
    const rows = await queryStrict<CardRow & { author: string | null; summary: string }>(
      `SELECT slug,name,asset_id::text,tags,graph_id,category_slug,cover_key,cover_url,
        status,bounty_amount::text,author,summary FROM agent_catalog
       WHERE visibility='public' AND review_status='approved' AND asset_id IS NOT NULL ORDER BY id`, []);
    c.header("Server-Timing", `directory;dur=${(performance.now() - started).toFixed(1)}`);
    return c.json({ prototypes: rows.map(r => ({
      id: r.slug, kind: "agent", name: r.name, role: r.author ?? "", tags: r.tags,
      description: r.summary, assetId: r.asset_id, coverKey: r.cover_key,
      coverUrl: r.cover_url ?? (r.cover_key ? coverFilePath(r.asset_id) : null),
      category: r.category_slug, graphId: r.graph_id, status: r.status, bountyYuan: Number(r.bounty_amount),
    })) });
  });
  const readGenres = async (c: Context) => {
    const started = performance.now();
    const { userId } = await identityOf(c);
    const rows = await queryStrict<CardRow & { description: string; resource_version: number | null; bounty_asset_id: string | null }>(
      `SELECT slug,name,asset_id::text,tags,graph_id,category_slug,cover_key,cover_url,
        status,bounty_amount::text,description,resource_version,bounty_asset_id::text FROM genre_catalog
       WHERE status<>'retired' AND asset_id IS NOT NULL AND
         ((visibility='public' AND review_status='approved') OR ($1::text IS NOT NULL AND creator_user_id=$1))
       ORDER BY position,id`, [userId]);
    c.header("Server-Timing", `directory;dur=${(performance.now() - started).toFixed(1)}`);
    return c.json({ genres: rows.map(r => {
      const cover = r.cover_url ?? (r.cover_key ? coverFilePath(r.asset_id) : null);
      return { id: r.slug, name: r.name, assetId: r.asset_id, language: "zh", tags: r.tags,
        summary: r.description || undefined, category: r.category_slug ?? undefined, graphId: r.graph_id ?? undefined,
        coverKey: r.cover_key || undefined,
        coverUrl: cover?.startsWith("/api/v1/covers/file/asset/") ? `${cover}?thumb=1` : cover,
        status: r.status === "draft" ? "not_started" : "ready", bountyYuan: Number(r.bounty_amount),
        bountyAssetId: r.bounty_asset_id ?? undefined, resourceVersion: r.resource_version ?? undefined };
    }) });
  };
  app.get("/api/v1/genres", readGenres);
  app.get("/api/v1/genres/cards", readGenres);
}
