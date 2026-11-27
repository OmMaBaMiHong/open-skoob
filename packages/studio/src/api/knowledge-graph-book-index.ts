import { deconstructionCompletedSql, queryStrict, listReuseGrantsByUser } from "@skoob/core/db";
import { canViewAsset } from "./resource-access.js";
import type { AuditGraphPort } from "./deconstruction-audit.js";

/** Shared book directory behind knowledge-graph/overview; no recommendations or creation decisions here. */
export async function readKnowledgeGraphBookIndex(neo4j: Pick<AuditGraphPort, "executeRead">, userId: string | null) {
  const graphRecords = await neo4j.executeRead<{ id: string; label: string | null }>(
    `MATCH (g:Graph) WHERE EXISTS { MATCH (g)-[:HAS_ENTITY]->() RETURN 1 }
     RETURN g.graph_id AS id, coalesce(g.title, g.graph_id) AS label`);
  const contentGraphs = [...new Map(graphRecords.filter(g => g.id).map(g => [g.id, g])).values()];
  const contentIds = contentGraphs.map((g) => g.id);
  const catalogRows = contentIds.length
    ? await queryStrict<{ slug: string; graph_id: string | null; title: string; author: string | null; total_words: string | null; asset_id?: string | null; ready: boolean; book_chapters: number | null }>(
        `SELECT slug,graph_id,title,author,total_words::text AS total_words,asset_id::text,book_chapters,(${deconstructionCompletedSql("book_catalog")}) AS ready FROM book_catalog WHERE graph_id=ANY($1::text[]) OR slug=ANY($1::text[])`,
        [contentIds])
    : [];
  const catalogByGraph = new Map(contentGraphs.flatMap(g => {
    const row = catalogRows.find(r => r.graph_id === g.id) ?? catalogRows.find(r => r.slug === g.id);
    return row ? [[g.id, row] as const] : [];
  }));
  const slugByGraph = new Map<string, string>();
  for (const g of contentGraphs) {
    slugByGraph.set(g.id, catalogByGraph.get(g.id)?.slug ?? g.id);
  }
  const bookSlugs = [...new Set(slugByGraph.values())];
  const [assetRows, ownBooks] = await Promise.all([
    queryStrict<{ id: string; slug: string; graph_id: string | null; creator_user_id: string | null; visibility: string; review_status: string; cover_url: string | null; unlock_price_yuan: string }>(
      "SELECT id::text, slug, graph_id, creator_user_id, visibility, review_status, cover_url, unlock_price_yuan::text FROM asset WHERE type='book' AND (slug = ANY($1::text[]) OR graph_id = ANY($2::text[]))", [bookSlugs, contentIds]),
    queryStrict<{ slug: string; graph_id: string; owner_user_id: string | null; member: boolean; title: string; status: string; target_chapters: number }>(
      `SELECT slug,coalesce(nullif(config->>'tianyanGraphId',''),slug) AS graph_id,owner_user_id,title,status,target_chapters,
        EXISTS(SELECT 1 FROM book_member m WHERE m.book_id=book.slug AND m.user_id=$2) AS member
       FROM book WHERE slug=ANY($1::text[]) OR config->>'tianyanGraphId'=ANY($1::text[])`,
      [contentIds, userId]),
  ]);
  const grants = userId ? await listReuseGrantsByUser(userId, 1000) : [];
  const grantedIds = new Set(grants.map(grant => String(grant.asset_id)));
  const readableGraphs = new Set<string>();
  const publicGraphs = new Set<string>();
  const assetByGraph = new Map<string, typeof assetRows>();
  for (const g of contentGraphs) {
    // 已登记 graph_id 的资产只能授权那张图，不能借同名/同 slug 的公开资产放行。
    const exact = assetRows.filter(a => a.graph_id === g.id);
    const legacy = assetRows.filter(a => a.graph_id == null && a.slug === slugByGraph.get(g.id));
    const catalogAssetId = catalogByGraph.get(g.id)?.asset_id;
    const assets = (exact.length ? exact : legacy.length === 1 ? legacy : [])
      .filter(a => !catalogAssetId || a.id === catalogAssetId);
    assetByGraph.set(g.id, assets);
    const isPublic = assets.some(a => canViewAsset(a, null));
    const isOwner = Boolean(userId && ((assets.length === 1 && assets[0]!.creator_user_id === userId)
      || ownBooks.some(b => (b.graph_id ?? b.slug) === g.id && (b.owner_user_id === userId || b.member))));
    const readablePublic = assets.length === 1 && assets.some(a => a.visibility === "public"
      && (Number(a.unlock_price_yuan ?? 0) === 0 || grantedIds.has(a.id)));
    if (isPublic) publicGraphs.add(g.id);
    if (isOwner || readablePublic) readableGraphs.add(g.id);
  }
  return { contentGraphs, contentIds, catalogByGraph, slugByGraph, bookSlugs, readableGraphs, publicGraphs, assetByGraph, ownBooks };
}
