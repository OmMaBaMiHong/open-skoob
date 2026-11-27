/**
 * 拆解师复用分账 store——配置、交易流水、复用授权三张表的读写。
 *
 * 设计与边界（docs/plans/2026-09-26-decon-reuse-marketplace.md）：
 * - 钱不在这里动：本模块只记商业事实。真实扣款/加款由 studio 的
 *   sub2api-balance 客户端调中转站 admin 接口完成，note 带 trade 号对账。
 * - 定价时点算，不存快照：价格每次按配置与成本台账现算，改比例即刻生效。
 * - 平台抽成不落行：只给作者加他那份，差额天然留存，流水里可推算。
 */
import { randomUUID } from "node:crypto";
import { queryStrict } from "./pool.js";

/* ── 一、分成配置 ──────────────────────────────────────────────────────── */

export type CostBasis = "actual" | "estimated" | "total";

export interface ReuseConfig {
  enabled: boolean;
  reusePriceRatio: number;
  authorShareRatio: number;
  minReusePrice: number;
  costBasis: CostBasis;
}

interface ConfigRow {
  enabled: boolean;
  reuse_price_ratio: string;
  author_share_ratio: string;
  min_reuse_price: string;
  cost_basis: CostBasis;
}

function configOf(row: ConfigRow): ReuseConfig {
  return {
    enabled: row.enabled,
    reusePriceRatio: Number(row.reuse_price_ratio),
    authorShareRatio: Number(row.author_share_ratio),
    minReusePrice: Number(row.min_reuse_price),
    costBasis: row.cost_basis,
  };
}

export async function getReuseConfig(): Promise<ReuseConfig> {
  const rows = await queryStrict<ConfigRow>(`SELECT * FROM decon_reuse_config WHERE id = 1`, []);
  // 迁移已种子单行；理论上不会缺，缺了按默认值兜底而不是炸掉整个入口。
  return rows[0]
    ? configOf(rows[0])
    : {
        enabled: false,
        reusePriceRatio: 0.625,
        authorShareRatio: 0.8,
        minReusePrice: 0.5,
        costBasis: "actual" as CostBasis,
      };
}

export interface ReuseConfigPatch {
  enabled?: boolean;
  reusePriceRatio?: number;
  authorShareRatio?: number;
  minReusePrice?: number;
  costBasis?: CostBasis;
}

export async function updateReuseConfig(patch: ReuseConfigPatch, by: string): Promise<ReuseConfig> {
  const current = await getReuseConfig();
  const next = {
    enabled: patch.enabled ?? current.enabled,
    reusePriceRatio: patch.reusePriceRatio ?? current.reusePriceRatio,
    authorShareRatio: patch.authorShareRatio ?? current.authorShareRatio,
    minReusePrice: patch.minReusePrice ?? current.minReusePrice,
    costBasis: patch.costBasis ?? current.costBasis,
  };
  if (next.reusePriceRatio <= 0) throw new Error("reuse_price_ratio 必须大于 0");
  if (next.authorShareRatio <= 0 || next.authorShareRatio >= 1) {
    throw new Error("author_share_ratio 必须在 (0,1) 区间");
  }
  if (next.minReusePrice < 0) throw new Error("min_reuse_price 不能为负");
  await queryStrict(
    `UPDATE decon_reuse_config
     SET enabled=$1, reuse_price_ratio=$2, author_share_ratio=$3, min_reuse_price=$4,
         cost_basis=$5, updated_at=now(), updated_by=$6
     WHERE id=1`,
    [
      next.enabled,
      next.reusePriceRatio,
      next.authorShareRatio,
      next.minReusePrice,
      next.costBasis,
      by,
    ],
  );
  return next;
}

/* ── 二、成本与定价 ────────────────────────────────────────────────────── */

/**
 * 一份拆解资产的生产成本：成本台账按 slug 聚合（该 slug 全部 run 的成功调用，
 * 剔除作废）。口径由配置决定——默认 actual（实付，即原作者真金白银花掉的）。
 * 单表查询：先按 slug 找 run，再按 run_id 聚合调用（全库规矩：不 JOIN）。
 */
export async function reuseCostForSlug(slug: string, basis: CostBasis): Promise<number> {
  const column = basis === "estimated" ? "estimated_usd" : basis === "total" ? "total_usd" : "actual_usd";
  const runs = await queryStrict<{ id: string }>(
    `SELECT id FROM deconstruction_cost_run WHERE slug=$1`,
    [slug],
  );
  if (runs.length === 0) return 0;
  const rows = await queryStrict<{ total: string | null }>(
    `SELECT sum(${column}) AS total FROM deconstruction_cost_call
     WHERE run_id = ANY($1) AND status='succeeded' AND NOT voided`,
    [runs.map((row) => row.id)],
  );
  return Number(rows[0]?.total ?? 0);
}

export interface ReuseQuote {
  price: number;
  authorCredit: number;
  platformFee: number;
}

/** 金额四舍五入到 0.0001（余额链路精度够用，展示层再截两位）。 */
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** 复用价 = max(最低价, 成本×系数)；作者按比例分，平台拿尾差避免舍入漂移。 */
export function quoteReuse(cost: number, config: Pick<ReuseConfig, "reusePriceRatio" | "authorShareRatio" | "minReusePrice">): ReuseQuote {
  const price = round4(Math.max(config.minReusePrice, cost * config.reusePriceRatio));
  const authorCredit = round4(price * config.authorShareRatio);
  return { price, authorCredit, platformFee: round4(price - authorCredit) };
}

/* ── 三、交易流水 ──────────────────────────────────────────────────────── */

export type TradeStatus = "paid_pending_credit" | "completed" | "credit_failed";

export interface ReuseTradeInput {
  assetId: number;
  assetSlug: string;
  buyerUserId: string;
  sellerUserId: string;
  quote: ReuseQuote;
  note?: string;
}

export interface ReuseTradeRow {
  id: string;
  asset_id: string; // bigint 列运行时是字符串（与 cost ledger 同约定）
  asset_slug: string;
  buyer_user_id: string;
  seller_user_id: string;
  price: string;
  author_credit: string;
  platform_fee: string;
  status: TradeStatus;
  note: string;
  created_at: Date;
  completed_at: Date | null;
}

export function createReuseTrade(input: ReuseTradeInput): Promise<string> {
  const id = randomUUID();
  return queryStrict(
    `INSERT INTO decon_reuse_trade
       (id, asset_id, asset_slug, buyer_user_id, seller_user_id, price, author_credit, platform_fee, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      id,
      input.assetId,
      input.assetSlug,
      input.buyerUserId,
      input.sellerUserId,
      input.quote.price,
      input.quote.authorCredit,
      input.quote.platformFee,
      input.note ?? "",
    ],
  ).then(() => id);
}

export async function markTradeCompleted(id: string): Promise<void> {
  await queryStrict(
    `UPDATE decon_reuse_trade SET status='completed', completed_at=now()
     WHERE id=$1 AND status='paid_pending_credit'`,
    [id],
  );
}

export async function markTradeCreditFailed(id: string): Promise<void> {
  await queryStrict(
    `UPDATE decon_reuse_trade SET status='credit_failed' WHERE id=$1 AND status='paid_pending_credit'`,
    [id],
  );
}

/** 补加款重试的入口：credit_failed 重新排队（其余状态不动，状态机单向）。 */
export async function requeueFailedTrade(id: string): Promise<void> {
  await queryStrict(
    `UPDATE decon_reuse_trade SET status='paid_pending_credit' WHERE id=$1 AND status='credit_failed'`,
    [id],
  );
}

export async function getReuseTrade(id: string): Promise<ReuseTradeRow | null> {
  const rows = await queryStrict<ReuseTradeRow>(`SELECT * FROM decon_reuse_trade WHERE id=$1`, [id]);
  return rows[0] ?? null;
}

/** 待结清流水（重试扫描）：买家已扣、作者的钱还没落袋的。 */
export async function unsettledTrades(limit = 50): Promise<ReuseTradeRow[]> {
  return queryStrict<ReuseTradeRow>(
    `SELECT * FROM decon_reuse_trade
     WHERE status IN ('paid_pending_credit','credit_failed')
     ORDER BY created_at ASC LIMIT $1`,
    [limit],
  );
}

export async function listTradesBySeller(userId: string, limit = 50): Promise<ReuseTradeRow[]> {
  return queryStrict<ReuseTradeRow>(
    `SELECT * FROM decon_reuse_trade WHERE seller_user_id=$1 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit],
  );
}

export async function listTradesByBuyer(userId: string, limit = 50): Promise<ReuseTradeRow[]> {
  return queryStrict<ReuseTradeRow>(
    `SELECT * FROM decon_reuse_trade WHERE buyer_user_id=$1 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit],
  );
}

export interface SellerStats {
  reuseCount: number;
  totalCredit: number;
}

/** 拆解师视角的累计：被复用次数（全部流水）/ 累计分成（只算结清的）。 */
export async function sellerStats(userId: string): Promise<SellerStats> {
  const rows = await queryStrict<{ n: string; credit: string | null }>(
    `SELECT count(*) AS n, sum(author_credit) FILTER (WHERE status='completed') AS credit
     FROM decon_reuse_trade WHERE seller_user_id=$1`,
    [userId],
  );
  return { reuseCount: Number(rows[0]?.n ?? 0), totalCredit: Number(rows[0]?.credit ?? 0) };
}

export interface LeaderboardRow extends SellerStats {
  sellerUserId: string;
}

/** 拆解榜：按被复用次数排。period=month 只看本月。 */
export async function reuseLeaderboard(period: "all" | "month", limit = 50): Promise<LeaderboardRow[]> {
  const where = period === "month" ? `WHERE created_at >= date_trunc('month', now())` : "";
  const rows = await queryStrict<{ seller_user_id: string; n: string; credit: string | null }>(
    `SELECT seller_user_id, count(*) AS n, sum(author_credit) FILTER (WHERE status='completed') AS credit
     FROM decon_reuse_trade ${where}
     GROUP BY seller_user_id
     ORDER BY count(*) DESC, sum(author_credit) FILTER (WHERE status='completed') DESC NULLS LAST
     LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({
    sellerUserId: row.seller_user_id,
    reuseCount: Number(row.n),
    totalCredit: Number(row.credit ?? 0),
  }));
}

/* ── 四、复用授权 ──────────────────────────────────────────────────────── */

export interface ReuseGrantInput {
  assetId: number;
  assetSlug: string;
  userId: string;
  tradeId: string | null;
}

/** 挂到名下。已存在（重复购买/并发双击）返回 false，调用方视作已授权。 */
export async function grantReuse(input: ReuseGrantInput): Promise<boolean> {
  const result = await queryStrict<{ id: number }>(
    `INSERT INTO decon_reuse_grant (asset_id, asset_slug, user_id, trade_id)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (asset_id, user_id) DO NOTHING
     RETURNING id`,
    [input.assetId, input.assetSlug, input.userId, input.tradeId],
  );
  return result.length > 0;
}

export async function hasReuseGrant(userId: string, assetId: number): Promise<boolean> {
  const rows = await queryStrict<{ id: number }>(
    `SELECT id FROM decon_reuse_grant WHERE user_id=$1 AND asset_id=$2 LIMIT 1`,
    [userId, assetId],
  );
  return rows.length > 0;
}

export interface ReuseGrantRow {
  id: string;
  asset_id: string; // bigint 列运行时是字符串
  asset_slug: string;
  user_id: string;
  trade_id: string | null;
  created_at: Date;
}

export async function listReuseGrantsByUser(userId: string, limit = 200): Promise<ReuseGrantRow[]> {
  return queryStrict<ReuseGrantRow>(
    `SELECT * FROM decon_reuse_grant WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit],
  );
}

/** 一个资产被多少人复用过（卡片上的"已被 N 人复用"）。 */
export async function reuseCountForAsset(assetId: number): Promise<number> {
  const rows = await queryStrict<{ n: string }>(
    `SELECT count(*) AS n FROM decon_reuse_grant WHERE asset_id=$1`,
    [assetId],
  );
  return Number(rows[0]?.n ?? 0);
}

/* ── 五、海报数据辅助 ──────────────────────────────────────────────────── */

/** 一份拆解的深读工作量：成本台账按 slug 汇总总 tokens（两步单表查询）。 */
export async function tokensForSlug(slug: string): Promise<number> {
  const runs = await queryStrict<{ id: string }>(
    `SELECT id FROM deconstruction_cost_run WHERE slug=$1`,
    [slug],
  );
  if (runs.length === 0) return 0;
  const rows = await queryStrict<{ total: string | null }>(
    `SELECT sum(total_tokens) AS total FROM deconstruction_cost_call
     WHERE run_id = ANY($1) AND status='succeeded' AND NOT voided`,
    [runs.map((row) => row.id)],
  );
  return Number(rows[0]?.total ?? 0);
}
