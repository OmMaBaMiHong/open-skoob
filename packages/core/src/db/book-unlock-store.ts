/**
 * 付费解锁 store——解锁配置、交易流水、站内通知三张表的读写。
 *
 * 设计与边界（老板 2026-10-01 定案）：
 * - 钱不在这里动：本模块只记商业事实。真实扣款/退款由 studio 的
 *   sub2api-balance 客户端调中转站 admin 接口完成，note 带 trade 号对账。
 * - 授权沿用 decon_reuse_grant（grantReuse/hasReuseGrant）——解锁 = 获得资产
 *   使用权，图谱下钻、聊天挂母本、写书挂载共用同一份授权判定，不另立山头。
 * - 平台全额入账，无分账：trade 只记买家扣款事实，不做作者加款。
 */
import { randomUUID } from "node:crypto";
import { queryStrict } from "./pool.js";

/* ── 一、解锁配置（单例）───────────────────────────────────────────────── */

export interface UnlockPriceTier {
  /** 该档最低字数（字）。 */
  minWords: number;
  /** 该档解锁价（元，中转站余额）。 */
  priceYuan: number;
}

export interface UnlockConfig {
  enabled: boolean;
  tiers: UnlockPriceTier[];
  minGraphEntities: number;
}

interface ConfigRow {
  enabled: boolean;
  tiers: unknown;
  min_graph_entities: number;
}

function tiersOf(raw: unknown): UnlockPriceTier[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((t) => {
      const tier = t as { min_words?: unknown; price_yuan?: unknown; minWords?: unknown; priceYuan?: unknown };
      return {
        minWords: Number(tier.min_words ?? tier.minWords),
        priceYuan: Number(tier.price_yuan ?? tier.priceYuan),
      };
    })
    .filter((t) => Number.isSafeInteger(t.minWords) && Number.isFinite(t.priceYuan) && t.minWords > 0 && t.priceYuan > 0)
    .sort((a, b) => a.minWords - b.minWords);
}

export async function getUnlockConfig(): Promise<UnlockConfig> {
  const rows = await queryStrict<ConfigRow>(`SELECT enabled, tiers, min_graph_entities FROM book_unlock_config WHERE id = 1`, []);
  // 迁移已种子单行；缺了按默认值兜底而不是炸掉整个入口。
  return rows[0]
    ? { enabled: rows[0].enabled, tiers: tiersOf(rows[0].tiers), minGraphEntities: Number(rows[0].min_graph_entities) }
    : {
        enabled: false,
        tiers: [{ minWords: 300_000, priceYuan: 2 }, { minWords: 1_000_000, priceYuan: 10 }],
        minGraphEntities: 50,
      };
}

export async function updateUnlockConfig(patch: { enabled?: boolean; tiers?: UnlockPriceTier[]; minGraphEntities?: number; updatedBy?: string }): Promise<void> {
  await queryStrict(
    `UPDATE book_unlock_config SET
       enabled = COALESCE($2, enabled),
       tiers = COALESCE($3, tiers),
       min_graph_entities = COALESCE($4, min_graph_entities),
       updated_at = now(),
       updated_by = COALESCE($5, updated_by)
     WHERE id = 1`,
    [1, patch.enabled ?? null, patch.tiers ? JSON.stringify(patch.tiers.map((tier) => ({ min_words: tier.minWords, price_yuan: tier.priceYuan }))) : null, patch.minGraphEntities ?? null, patch.updatedBy ?? null],
  );
}

/**
 * 按字数定档。低于首档 = 创作初期，返回 null（不可解锁）。
 * 命中规则：取 words >= minWords 的最后一档——配置升序存储，这里不假设调用方排过。
 */
export function tierForWords(words: number, tiers: UnlockPriceTier[]): UnlockPriceTier | null {
  if (!Number.isFinite(words) || words <= 0 || tiers.length === 0) return null;
  const hit = [...tiers].sort((a, b) => a.minWords - b.minWords)
    .filter((t) => words >= t.minWords)
    .pop();
  return hit ?? null;
}

/* ── 二、交易流水 ──────────────────────────────────────────────────────── */

export interface UnlockTradeInput {
  assetId: number;
  assetSlug: string;
  graphId: string;
  buyerUserId: string;
  ownerUserId: string | null;
  price: number;
  words: number | null;
  tierLabel: string;
}

export type UnlockTradeStatus = "reserved" | "debit_pending" | "grant_pending" | "paid" | "refund_pending" | "refund_failed" | "refunded" | "failed";

export interface UnlockTradeRow {
  id: string;
  asset_id: string;
  buyer_user_id: string;
  price: string;
  status: UnlockTradeStatus;
  debit_attempted_at: Date | null;
  refund_attempted_at: Date | null;
}

/** 活动交易唯一；失败/已退交易保留原样，新尝试另记一行。 */
export async function reserveUnlockTrade(input: UnlockTradeInput): Promise<UnlockTradeRow> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const rows = await queryStrict<UnlockTradeRow>(
      `INSERT INTO book_unlock_trade (id, asset_id, asset_slug, graph_id, buyer_user_id, owner_user_id, price, words, tier_label, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'reserved')
       ON CONFLICT (asset_id, buyer_user_id) WHERE status NOT IN ('failed', 'refunded') DO NOTHING
       RETURNING id, asset_id::text, buyer_user_id, price::text, status, debit_attempted_at, refund_attempted_at`,
      [randomUUID(), input.assetId, input.assetSlug, input.graphId, input.buyerUserId, input.ownerUserId, input.price, input.words, input.tierLabel],
    );
    if (rows[0]) return rows[0];
    const existing = await queryStrict<UnlockTradeRow>(
      `SELECT id, asset_id::text, buyer_user_id, price::text, status, debit_attempted_at, refund_attempted_at
       FROM book_unlock_trade WHERE asset_id=$1 AND buyer_user_id=$2
         AND status NOT IN ('failed', 'refunded') LIMIT 1`, [input.assetId, input.buyerUserId]);
    if (existing[0]) return existing[0];
  }
  throw new Error("解锁交易状态正在变化，请重试。");
}

/** 只允许单请求领走外部结算；超 110 分钟的未知结果必须人工对账。 */
export async function claimUnlockDebit(tradeId: string): Promise<boolean> {
  const rows = await queryStrict<{ id: string }>(
    `UPDATE book_unlock_trade SET status='debit_pending', debit_attempted_at=now()
     WHERE id=$1 AND (status='reserved' OR (status='debit_pending'
       AND debit_attempted_at < now() - interval '60 seconds'
       AND created_at > now() - interval '110 minutes')) RETURNING id`, [tradeId]);
  return rows.length > 0;
}

export async function markUnlockDebited(tradeId: string): Promise<void> {
  const rows = await queryStrict<{ id: string }>(
    `UPDATE book_unlock_trade SET status='grant_pending', grant_attempted_at=now()
     WHERE id=$1 AND status='debit_pending' RETURNING id`, [tradeId]);
  if (!rows[0]) throw new Error("解锁扣款流水状态未落库。");
}

export async function claimUnlockGrant(tradeId: string): Promise<boolean> {
  const rows = await queryStrict<{ id: string }>(
    `UPDATE book_unlock_trade SET grant_attempted_at=now()
     WHERE id=$1 AND status='grant_pending'
       AND grant_attempted_at < now() - interval '60 seconds' RETURNING id`, [tradeId]);
  return rows.length > 0;
}

export async function markUnlockPaid(tradeId: string): Promise<void> {
  await queryStrict(`UPDATE book_unlock_trade SET status='paid' WHERE id=$1 AND status='grant_pending'`, [tradeId]);
}

export async function markUnlockDebitFailed(tradeId: string): Promise<void> {
  await queryStrict(`UPDATE book_unlock_trade SET status='failed' WHERE id=$1 AND status='debit_pending'`, [tradeId]);
}

export async function claimUnlockRefund(tradeId: string): Promise<boolean> {
  const rows = await queryStrict<{ id: string }>(
    `UPDATE book_unlock_trade SET status='refund_pending', refund_attempted_at=now(),
       refund_started_at=COALESCE(refund_started_at, now())
     WHERE id=$1 AND (status='grant_pending' OR (status='refund_failed'
       AND refund_started_at > now() - interval '110 minutes') OR (status='refund_pending'
       AND refund_attempted_at < now() - interval '60 seconds'
       AND refund_started_at > now() - interval '110 minutes')) RETURNING id`, [tradeId]);
  return rows.length > 0;
}

export async function finishUnlockRefund(tradeId: string, refunded: boolean): Promise<void> {
  await queryStrict(`UPDATE book_unlock_trade SET status=$2 WHERE id=$1 AND status='refund_pending'`,
    [tradeId, refunded ? "refunded" : "refund_failed"]);
}

/* ── 三、站内通知（最小版）─────────────────────────────────────────────── */

export interface NotificationInput {
  userId: string;
  type: string;
  title: string;
  body?: string;
  ref?: Record<string, unknown>;
}

export async function createNotification(input: NotificationInput): Promise<void> {
  await queryStrict(
    `INSERT INTO notification (user_id, type, title, body, ref) VALUES ($1, $2, $3, $4, $5)`,
    [input.userId, input.type, input.title, input.body ?? "", JSON.stringify(input.ref ?? {})],
  );
}

export interface NotificationRow {
  id: string;
  type: string;
  title: string;
  body: string;
  ref: Record<string, unknown>;
  read: boolean;
  created_at: Date;
}

export async function listNotifications(userId: string, limit = 30): Promise<NotificationRow[]> {
  // 个人通知（user_id=本人）+ 全员公告（type='announcement'，user_id 为空串广播行）。
  return queryStrict<NotificationRow>(
    `SELECT id::text AS id, type, title, body, ref, read, created_at
     FROM notification WHERE user_id = $1 OR (type = 'announcement' AND user_id = '')
     ORDER BY created_at DESC LIMIT $2`,
    [userId, Math.min(Math.max(limit, 1), 100)],
  );
}

export async function unreadNotificationCount(userId: string): Promise<number> {
  const rows = await queryStrict<{ n: string }>(`SELECT count(*) AS n FROM notification WHERE user_id = $1 AND read = false`, [userId]);
  return Number(rows[0]?.n ?? 0);
}

export async function markNotificationsRead(userId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) {
    await queryStrict(`UPDATE notification SET read = true WHERE user_id = $1 AND read = false`, [userId]);
    return;
  }
  await queryStrict(`UPDATE notification SET read = true WHERE user_id = $1 AND id = ANY($2::bigint[])`, [userId, ids]);
}
