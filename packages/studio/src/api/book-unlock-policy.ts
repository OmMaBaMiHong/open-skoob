/** Published template access uses one platform price and one asset grant. */
import type { Context } from "hono";
import { queryStrict, deconstructionCompletedSql } from "@skoob/core/db";

export interface BookUnlockInfo {
  assetId: string;
  slug: string;
  graphId: string;
  title: string;
  author: string | null;
  ownerId: string | null;
  visibility: string;
  words: number | null;
  entities: number | null;
  eligible: boolean;
  reason: "ok" | "creation-early";
  priceYuan: number;
  tierLabel: string;
}

/** Resolve the actual asset, never borrow a grant or price from a same-title graph. */
export async function unlockInfoFor(reference: string): Promise<BookUnlockInfo | null> {
  const rows = await queryStrict<{
    id: string; slug: string; graph_id: string | null; title: string; author: string | null;
    creator_user_id: string | null; visibility: string; origin: string | null;
    lifecycle: string; unlock_price_yuan: string;
  }>(`SELECT id::text,slug,graph_id,title,author,creator_user_id,visibility,origin,lifecycle,unlock_price_yuan::text
      FROM asset WHERE type='book' AND (id::text=$1 OR graph_id=$1 OR slug=$1)`, [reference]);
  const exact = rows.filter(row => row.id === reference || row.graph_id === reference);
  const candidates = exact.length ? exact : rows;
  if (candidates.length !== 1) return null;
  const asset = candidates[0]!;
  const [catalog] = await queryStrict<{ ready: boolean; total_words: string | null }>(
    `SELECT (${deconstructionCompletedSql('bc')}) AS ready,total_words::text
     FROM book_catalog bc WHERE asset_id=$1 OR (graph_id=$2 AND slug=$3)
     ORDER BY (asset_id=$1) DESC LIMIT 1`, [asset.id, asset.graph_id ?? asset.slug, asset.slug]);
  const eligible = catalog?.ready ?? (asset.origin === "deconstructed" && asset.lifecycle === "ready");
  return {
    assetId: asset.id, slug: asset.slug, graphId: asset.graph_id ?? asset.slug,
    title: asset.title, author: asset.author, ownerId: asset.creator_user_id, visibility: asset.visibility,
    words: catalog?.total_words != null ? Number(catalog.total_words) : null, entities: null,
    eligible, reason: eligible ? "ok" : "creation-early", priceYuan: Number(asset.unlock_price_yuan), tierLabel: "",
  };
}

export function unlockDenial(c: Context, info: BookUnlockInfo): Response {
  const { ownerId: _ownerId, ...publicInfo } = info;
  return c.json({ error: {
    code: info.eligible ? "UNLOCK_REQUIRED" : "BOOK_CREATION_EARLY",
    message: info.eligible ? `《${info.title}》是付费公开模板，解锁后可查看图谱并用于二创。` : "拆书尚未完成，暂不可解锁。",
    unlock: publicInfo,
  } }, 403);
}
