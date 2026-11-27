/**
 * Existing deconstruction offer metadata and historical seller accounting.
 * New purchases use /book-unlock and never create a revenue-sharing trade.
 *
 */
import { Hono } from "hono";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  getReuseConfig, updateReuseConfig,
  markTradeCompleted, markTradeCreditFailed, requeueFailedTrade,
  unsettledTrades, listTradesBySeller, sellerStats, reuseLeaderboard,
  listReuseGrantsByUser,
  type ReuseConfigPatch, type ReuseQuote,
} from "@skoob/core/db";
import { queryStrict } from "@skoob/core/db";
import { identityOf, platformAdminOnly, adminActorOf } from "./auth-context.js";
import { creditSeller } from "./sub2api-balance.js";
import { unlockInfoFor } from "./book-unlock-policy.js";

class ReuseError extends Error {
  constructor(readonly status: ContentfulStatusCode, readonly code: string, message: string) { super(message); }
}

function errorResponse(c: Context, error: unknown): Response | undefined {
  if (error instanceof ReuseError) {
    return c.json({ error: { code: error.code, message: error.message } }, error.status);
  }
  return undefined;
}

interface OfferAssetRow {
  id: string;
  slug: string;
  graph_id: string | null;
  title: string;
  author: string | null;
  creator_user_id: string;
  creator_name: string | null;
  summary: string;
  visibility: string;
  unlock_price_yuan: string;
}

/** 拆书记录 slug：成本台账与 /deconstruction/:slug 都认它。 */
const recordSlugOf = (row: Pick<OfferAssetRow, "slug" | "graph_id">): string =>
  row.graph_id && row.graph_id.trim() ? row.graph_id : row.slug;

async function offerAssets(slug: string, userId: string | null): Promise<OfferAssetRow[]> {
  const rows = await queryStrict<OfferAssetRow & { record_slug: string }>(
    `SELECT id::text AS id, slug, graph_id, title, author, creator_user_id,
            creator_name, summary, visibility, unlock_price_yuan::text,
            COALESCE(NULLIF(graph_id,''), slug) AS record_slug
     FROM asset
     WHERE type='book' AND visibility='public' AND lifecycle='ready' AND origin='deconstructed'
       AND (slug=$1 OR graph_id=$1)
       AND creator_user_id IS NOT NULL AND ($2::text IS NULL OR creator_user_id <> $2)`,
    [slug, userId],
  );
  if (rows.length === 0) return [];
  // 记录已删除/清除中的产物不再上货架（两步单表查询，应用层过滤——全库规矩）。
  const lifecycles = await queryStrict<{ slug: string; deleted_at: Date | null; purge_state: string | null }>(
    `SELECT slug, deleted_at, purge_state FROM deconstruction_record_lifecycle WHERE slug = ANY($1)`,
    [rows.map((row) => row.record_slug)],
  );
  const dead = new Set(
    lifecycles.filter((row) => row.deleted_at || row.purge_state).map((row) => row.slug),
  );
  const eligible = await Promise.all(rows.map(row => unlockInfoFor(row.id)));
  return rows.filter((row, index) => !dead.has(row.record_slug) && eligible[index]?.eligible);
}

async function reuseCountsByAsset(assetIds: readonly number[]): Promise<Map<number, number>> {
  if (assetIds.length === 0) return new Map();
  const rows = await queryStrict<{ asset_id: string; n: string }>(
    `SELECT asset_id, count(*) AS n FROM decon_reuse_grant WHERE asset_id = ANY($1) GROUP BY asset_id`,
    [assetIds],
  );
  return new Map(rows.map((row) => [Number(row.asset_id), Number(row.n)]));
}

interface OfferCard {
  assetId: string;
  slug: string;
  title: string;
  author: string | null;
  creatorUserId: string;
  creatorName: string | null;
  summary: string;
  reuseCount: number;
  quote: ReuseQuote;
  granted: boolean;
}

async function offerCardsFor(slug: string, userId: string | null): Promise<{ enabled: boolean; offers: OfferCard[] }> {
  const rows = await offerAssets(slug, userId);
  if (rows.length === 0) return { enabled: true, offers: [] };
  const [counts, grants] = await Promise.all([
    reuseCountsByAsset(rows.map((row) => Number(row.id))),
    userId ? listReuseGrantsByUser(userId, 500) : Promise.resolve([]),
  ]);
  const grantedIds = new Set(grants.map((grant) => Number(grant.asset_id)));
  const offers = await Promise.all(rows.map(async (row) => {
    const price = Number(row.unlock_price_yuan);
    return {
      assetId: row.id,
      slug: recordSlugOf(row),
      title: row.title,
      author: row.author,
      creatorUserId: row.creator_user_id,
      creatorName: row.creator_name,
      summary: row.summary,
      reuseCount: counts.get(Number(row.id)) ?? 0,
      quote: { price, authorCredit: 0, platformFee: price },
      granted: Number(row.unlock_price_yuan) === 0 || grantedIds.has(Number(row.id)),
    };
  }));
  // 被复用多的在前——买家"用钱包投票"的结果就是最好的排序。
  offers.sort((a, b) => b.reuseCount - a.reuseCount || a.quote.price - b.quote.price);
  return { enabled: true, offers };
}

/* ── 分账补偿：加款失败进待补名单，任一分账接口被调用时懒补偿 ────────────── */
let settling = false;
async function settlePendingCredits(): Promise<void> {
  if (settling) return;
  settling = true;
  try {
    for (const trade of await unsettledTrades(20)) {
      if (trade.status === "credit_failed") await requeueFailedTrade(trade.id);
      const result = await creditSeller(
        trade.seller_user_id, Number(trade.author_credit),
        `decon-reuse trade:${trade.id} asset:${trade.asset_slug}`,
      );
      if (result.ok) await markTradeCompleted(trade.id);
      else await markTradeCreditFailed(trade.id);
    }
  } catch (error) {
    console.warn("[decon-reuse] 分账补偿失败（留在待补名单，下次再试）：", error);
  } finally {
    settling = false;
  }
}

export function registerDeconReuseRoutes(app: Hono): void {
  /* ── 查库：这本书有没有别人的拆解可复用 ────────────────────────────── */
  app.get("/api/v1/decon-reuse/offers", async (c) => {
    const slug = (c.req.query("slug") ?? "").trim();
    if (!slug) return c.json({ error: { code: "INVALID_INPUT", message: "缺少 slug。" } }, 400);
    const { userId } = await identityOf(c);
    void settlePendingCredits().catch(() => undefined);
    try {
      return c.json(await offerCardsFor(slug, userId));
    } catch (error) {
      const handled = errorResponse(c, error);
      if (handled) return handled;
      throw error;
    }
  });

  /* ── 看样：单个资产的摘要卡（免费，付款前唯一的信息来源） ──────────── */
  app.get("/api/v1/decon-reuse/preview", async (c) => {
    const assetId = Number(c.req.query("assetId") ?? "");
    if (!Number.isInteger(assetId) || assetId <= 0) {
      return c.json({ error: { code: "INVALID_INPUT", message: "缺少 assetId。" } }, 400);
    }
    try {
      const rows = await queryStrict<OfferAssetRow>(
        `SELECT id::text AS id, slug, graph_id, title, author, creator_user_id, creator_name, summary, visibility,unlock_price_yuan::text
         FROM asset WHERE id=$1 AND type='book' AND visibility='public' AND lifecycle='ready' AND creator_user_id IS NOT NULL`,
        [assetId],
      );
      const row = rows[0];
      if (!row || !(await unlockInfoFor(row.id))?.eligible) return c.json({ error: { code: "NOT_FOUND", message: "资产不存在或不可复用。" } }, 404);
      const price = Number(row.unlock_price_yuan);
      return c.json({
        assetId: row.id,
        slug: recordSlugOf(row),
        title: row.title,
        author: row.author,
        creatorName: row.creator_name,
        summary: row.summary,
        reuseCount: (await reuseCountsByAsset([assetId])).get(assetId) ?? 0,
        quote: { price, authorCredit: 0, platformFee: price },
        enabled: true,
      });
    } catch (error) {
      const handled = errorResponse(c, error);
      if (handled) return handled;
      throw error;
    }
  });

  /* ── 复用购买：扣买家 → 建流水/挂授权（立即可用）→ 异步加款给作者 ───── */
  app.post("/api/v1/decon-reuse/purchase", c => c.json({ error: {
    code: "USE_BOOK_UNLOCK", message: "复用已统一为平台资产解锁，请使用 /book-unlock。",
  } }, 410));

  /* ── 拆解师档案（我的页）──────────────────────────────────────────── */
  app.get("/api/v1/decon-masters/me", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
    void settlePendingCredits().catch(() => undefined);
    try {
      const [stats, assets, trades] = await Promise.all([
        sellerStats(userId),
        queryStrict<{ id: string; slug: string; graph_id: string | null; title: string; summary: string }>(
          `SELECT id::text AS id, slug, graph_id, title, summary FROM asset
           WHERE type='book' AND lifecycle='ready' AND origin='deconstructed' AND creator_user_id=$1
           ORDER BY updated_at DESC LIMIT 50`,
          [userId],
        ),
        listTradesBySeller(userId, 10),
      ]);
      const counts = await reuseCountsByAsset(assets.map((row) => Number(row.id)));
      return c.json({
        stats,
        assets: assets.map((row) => ({
          assetId: row.id,
          slug: recordSlugOf(row),
          title: row.title,
          summary: row.summary,
          reuseCount: counts.get(Number(row.id)) ?? 0,
        })),
        recentTrades: trades.map((trade) => ({
          tradeId: trade.id, assetSlug: trade.asset_slug,
          price: Number(trade.price), authorCredit: Number(trade.author_credit),
          status: trade.status, createdAt: trade.created_at,
        })),
      });
    } catch (error) {
      const handled = errorResponse(c, error);
      if (handled) return handled;
      throw error;
    }
  });

  /* ── 拆解榜 ───────────────────────────────────────────────────────── */
  app.get("/api/v1/decon-masters/leaderboard", async (c) => {
    const period = c.req.query("period") === "month" ? "month" : "all";
    void settlePendingCredits().catch(() => undefined);
    try {
      const rows = await reuseLeaderboard(period, 50);
      // 展示名：从资产表的 creator_name 取（同一 id 空间，单表可查）。
      const names = new Map<string, string | null>();
      if (rows.length > 0) {
        const nameRows = await queryStrict<{ creator_user_id: string; creator_name: string | null }>(
          `SELECT DISTINCT ON (creator_user_id) creator_user_id, creator_name FROM asset
           WHERE creator_user_id = ANY($1) AND creator_name IS NOT NULL`,
          [rows.map((row) => row.sellerUserId)],
        );
        for (const row of nameRows) names.set(row.creator_user_id, row.creator_name);
      }
      return c.json({
        period,
        rows: rows.map((row, index) => ({
          rank: index + 1,
          creatorUserId: row.sellerUserId,
          creatorName: names.get(row.sellerUserId) ?? `拆解师 ${row.sellerUserId}`,
          reuseCount: row.reuseCount,
          totalCredit: row.totalCredit,
        })),
      });
    } catch (error) {
      const handled = errorResponse(c, error);
      if (handled) return handled;
      throw error;
    }
  });

  /* ── 管理端：分成配置（v1 用接口调，后台页面 v2 再做）──────────────── */
  const configRoutes = new Hono();
  configRoutes.use("*", platformAdminOnly);
  configRoutes.get("/", async (c) => c.json(await getReuseConfig()));
  configRoutes.put("/", async (c) => {
    const body = await c.req.json().catch(() => ({})) as ReuseConfigPatch;
    try {
      const actor = await adminActorOf(c);
      return c.json(await updateReuseConfig(body, actor ?? "admin"));
    } catch (error) {
      if (error instanceof Error && /必须|不能为负|区间/.test(error.message)) {
        return c.json({ error: { code: "INVALID_INPUT", message: error.message } }, 400);
      }
      throw error;
    }
  });
  app.route("/api/v1/admin/decon-reuse-config", configRoutes);
}
