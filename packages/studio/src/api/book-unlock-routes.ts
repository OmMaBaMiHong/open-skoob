/**
 * 付费解锁与站内通知路由。
 *
 * 平台按公开资产定价（默认零元），零元直接可用；非零价格确认后才进入钱路。
 * 扣中转站余额，平台全额入账无分账；授权落 decon_reuse_grant——与拆解师复用
 * 同一份授权，图谱下钻 / 聊天挂母本 / 写书挂载一次解锁处处可用。
 * 顺序：算价 → 持久交易号 → 原子扣买家 → 挂授权；失败原路退并记准确状态。
 * 付费解锁成功给书主发一条站内通知。
 */
import { Hono } from "hono";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  queryStrict, getUnlockConfig, updateUnlockConfig,
  reserveUnlockTrade, claimUnlockDebit, markUnlockDebited, claimUnlockGrant, markUnlockPaid,
  markUnlockDebitFailed, claimUnlockRefund, finishUnlockRefund, grantReuse, hasReuseGrant,
  createNotification, listNotifications, unreadNotificationCount, markNotificationsRead,
  type UnlockPriceTier,
} from "@skoob/core/db";
import { identityOf, platformAdminOnly } from "./auth-context.js";
import { bookWriters, contributionShares, needsRoomGate, recordRevenueSplit, type ContributionShare } from "@skoob/core";
import { readBook as readBookRow } from "@skoob/core/db";

/** 资产对应一本多写作者的书时，返回当时的贡献份额；否则 null（照旧只通知书主）。 */
async function coCreationSharesOf(slug: string): Promise<ContributionShare[] | null> {
  const book = await readBookRow(slug).catch(() => null);
  if (!book || !needsRoomGate(await bookWriters(book.id))) return null;
  return contributionShares(book.id);
}
import { debitBuyer, creditSeller, gatewayBalanceConfigured } from "./sub2api-balance.js";
import { unlockInfoFor } from "./book-unlock-policy.js";

class UnlockError extends Error {
  constructor(readonly status: ContentfulStatusCode, readonly code: string, message: string) { super(message); }
}

function errorResponse(c: Context, error: unknown): Response | undefined {
  if (error instanceof UnlockError) {
    return c.json({ error: { code: error.code, message: error.message } }, error.status);
  }
  return undefined;
}

export function registerBookUnlockRoutes(app: Hono): void {
  /* ── 解锁：扣款 → 流水/授权 → 通知 ───────────────────────────────────── */
  app.post("/api/v1/book-unlock", async (c) => {
    const { userId, loggedIn } = await identityOf(c);
    if (!loggedIn || !userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后再解锁。" } }, 401);
    const body = await c.req.json().catch(() => ({})) as { graphId?: string; assetId?: string; expectedPriceYuan?: number };
    const reference = typeof body.assetId === "string" ? body.assetId.trim() : typeof body.graphId === "string" ? body.graphId.trim() : "";
    if (!reference) return c.json({ error: { code: "INVALID_INPUT", message: "缺少 assetId。" } }, 400);
    try {
      const info = await unlockInfoFor(reference);
      if (!info) throw new UnlockError(404, "NOT_FOUND", "资产不存在或引用不明确。");
      const graphId = info.graphId;
      const asset = { id: info.assetId, slug: info.slug };
      if (info.ownerId === userId) return c.json({ ok: true, owner: true, assetId: info.assetId });
      if (info.visibility !== "public") throw new UnlockError(404, "NOT_FOUND", "资产不存在或无权访问。");
      if (await hasReuseGrant(userId, Number(info.assetId))) {
        await queryStrict(`UPDATE book_unlock_trade SET status='paid' WHERE asset_id=$1 AND buyer_user_id=$2
          AND status='grant_pending' AND id=(SELECT trade_id FROM decon_reuse_grant WHERE asset_id=$1 AND user_id=$2)`, [Number(info.assetId), userId]);
        return c.json({ ok: true, already: true, assetId: info.assetId });
      }
      if (!info.eligible) throw new UnlockError(403, "BOOK_CREATION_EARLY", "拆书尚未完成，暂不可解锁。");
      if (info.priceYuan === 0) return c.json({ ok: true, priceYuan: 0, assetId: info.assetId, graphId });
      if (body.expectedPriceYuan !== info.priceYuan) {
        const { ownerId: _owner, ...quote } = info;
        return c.json({ error: { code: "PRICE_CHANGED", message: "请确认当前平台价格后解锁。", unlock: quote } }, 409);
      }
      if (!gatewayBalanceConfigured()) throw new UnlockError(503, "SETTLEMENT_UNAVAILABLE", "结算通道未配置，暂时无法完成付费解锁。");

      // 交易号先落 PG；同一买家/资产只有一笔有效交易，跨进程重试复用同一幂等键。
      const trade = await reserveUnlockTrade({
          assetId: Number(asset.id),
          assetSlug: info.slug,
          graphId,
          buyerUserId: userId,
          ownerUserId: info.ownerId,
          price: info.priceYuan!,
          words: info.words,
          tierLabel: info.tierLabel,
      });
      const price = Number(trade.price);
      if (price !== body.expectedPriceYuan) throw new UnlockError(409, "SETTLEMENT_PENDING", "已有交易价格不同，请先核对原付款。");
      const debitNote = `book-unlock trade:${trade.id} asset:${asset.id} buyer:${userId}`;
      const refund = async () => {
        if (!await claimUnlockRefund(trade.id)) throw new UnlockError(409, "SETTLEMENT_PENDING", "退款正在处理或需要人工核对，请稍后查看。");
        let refunded = false;
        try {
          refunded = (await creditSeller(userId, price, `${debitNote} refund`, `${trade.id}:refund`)).ok;
        } catch { /* 网络结果未知，保留待退款状态。 */ }
        await finishUnlockRefund(trade.id, refunded);
        throw new UnlockError(502, refunded ? "GRANT_FAILED_REFUNDED" : "REFUND_PENDING",
          refunded ? "授权失败，款项已退回。" : "授权失败，退款待核对，请勿重复付款。");
      };
      if (trade.status === "paid") throw new UnlockError(409, "SETTLEMENT_PENDING", "已结算授权需要核对，请勿重复付款。");
      if (trade.status === "refund_pending" || trade.status === "refund_failed") await refund();
      if (trade.status === "refunded" || trade.status === "failed") {
        throw new UnlockError(409, "SETTLEMENT_PENDING", "交易状态已变化，请重试。");
      }
      if (trade.status === "reserved" || trade.status === "debit_pending") {
        if (!await claimUnlockDebit(trade.id)) throw new UnlockError(409, "SETTLEMENT_PENDING", "解锁正在处理或需要人工核对，请勿重复付款。");
        const debit = await debitBuyer(userId, price, debitNote, `${trade.id}:debit`);
        if (!debit.ok) {
          if (debit.insufficient) await markUnlockDebitFailed(trade.id);
          throw new UnlockError(debit.insufficient ? 402 : 502,
            debit.insufficient ? "INSUFFICIENT_BALANCE" : "SETTLEMENT_PENDING",
            debit.insufficient ? `余额不足：本次解锁需要 ${price.toFixed(2)} 元余额。` : "扣款结果待核对，请勿重复付款。");
        }
        await markUnlockDebited(trade.id);
      } else if (trade.status === "grant_pending" && !await claimUnlockGrant(trade.id)) {
        throw new UnlockError(409, "SETTLEMENT_PENDING", "授权正在处理，请稍后重试。");
      }
      let created = false;
      try {
        created = await grantReuse({ assetId: Number(asset.id), assetSlug: asset.slug, userId, tradeId: trade.id });
      } catch { /* INSERT 结果不明，按交易号读回确认。 */ }
      if (!created) {
        const grant = await queryStrict<{ trade_id: string | null }>(
          `SELECT trade_id::text FROM decon_reuse_grant WHERE asset_id=$1 AND user_id=$2`,
          [Number(asset.id), userId]);
        // 同一笔 INSERT 成功但回包丢失可继续；其他交易已授权则退掉本笔钱。
        if (grant[0]?.trade_id !== trade.id) await refund();
      }
      await markUnlockPaid(trade.id);
      // 共创的书：按当时的贡献份额记账并通知每位写作者（fire-and-forget，不影响解锁结果）。
      const coShares = await coCreationSharesOf(asset.slug).catch(() => null);
      if (coShares) {
        void recordRevenueSplit({ tradeId: String(trade.id), bookId: asset.slug, assetId: String(asset.id), price, shares: coShares })
          .catch(() => undefined);
        for (const share of coShares) {
          void createNotification({
            userId: share.userId,
            type: "book-unlocked",
            title: `《${info.title}》被解锁`,
            body: `一位读者支付 ${price.toFixed(2)} 元解锁了这本书的知识图谱。按共创贡献你占 ${(share.shareBps / 100).toFixed(2)}%（写进正史 ${share.chapters} 章、提案被采纳 ${share.proposals} 条）。平台目前不向作者分成，这笔已记账备查。`,
            ref: { graphId, slug: info.slug, words: info.words, price, shareBps: share.shareBps },
          }).catch(() => undefined);
        }
      } else if (info.ownerId) {
        // 通知书主（fire-and-forget：通知失败不影响解锁结果）。
        void createNotification({
          userId: info.ownerId,
          type: "book-unlocked",
          title: `《${info.title}》被解锁`,
          body: `一位读者支付 ${price.toFixed(2)} 元解锁了这本书的知识图谱。`,
          ref: { graphId, slug: info.slug, words: info.words, price },
        }).catch(() => undefined);
      }
      return c.json({ ok: true, priceYuan: price, tierLabel: info.tierLabel, graphId });
    } catch (error) {
      const handled = errorResponse(c, error);
      if (handled) return handled;
      throw error;
    }
  });

  /* ── 站内通知：列表 / 未读数 / 标记已读 ──────────────────────────────── */
  app.get("/api/v1/notifications", async (c) => {
    const { userId, loggedIn } = await identityOf(c);
    // 未登录只给公告（公告条面向全员展示）；个人通知必须登录。
    if (!loggedIn || !userId) {
      const rows = await queryStrict<{ id: string; type: string; title: string; body: string; ref: Record<string, unknown>; read: boolean; created_at: Date }>(
        `SELECT id::text AS id, type, title, body, ref, read, created_at
         FROM notification WHERE type = 'announcement' AND user_id = '' ORDER BY created_at DESC LIMIT 5`, [],
      );
      return c.json({
        notifications: rows.map((n) => ({ id: n.id, type: n.type, title: n.title, body: n.body, ref: n.ref, read: true, createdAt: n.created_at })),
        unread: 0,
      });
    }
    const limit = Number(c.req.query("limit") ?? 30);
    const [items, unread] = await Promise.all([
      listNotifications(userId, Number.isFinite(limit) ? limit : 30),
      unreadNotificationCount(userId),
    ]);
    return c.json({
      notifications: items.map((n) => ({
        id: n.id, type: n.type, title: n.title, body: n.body,
        ref: n.ref, read: n.read, createdAt: n.created_at,
      })),
      unread,
    });
  });

  app.get("/api/v1/announcements", async (c) => {
    const rows = await queryStrict<{ id: string; title: string; body: string; ref: Record<string, unknown>; created_at: Date }>(
      `SELECT id::text AS id, title, body, ref, created_at FROM notification
       WHERE type='announcement' AND user_id='' ORDER BY created_at DESC LIMIT 5`, []);
    return c.json({ notifications: rows.map((n) => ({ id: n.id, type: "announcement", title: n.title, body: n.body,
      ref: n.ref, read: false, createdAt: n.created_at })) });
  });

  app.get("/api/v1/notifications/unread-count", async (c) => {
    const { userId, loggedIn } = await identityOf(c);
    if (!loggedIn || !userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
    return c.json({ unread: await unreadNotificationCount(userId) });
  });

  app.post("/api/v1/notifications/read", async (c) => {
    const { userId, loggedIn } = await identityOf(c);
    if (!loggedIn || !userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
    const body = await c.req.json().catch(() => ({})) as { ids?: string[]; all?: boolean };
    await markNotificationsRead(userId, body.all ? [] : (body.ids ?? []).map(String));
    return c.json({ ok: true, unread: await unreadNotificationCount(userId) });
  });

  /* ── 管理端：解锁开关 / 档位 / 底线（归库可改）───────────────────────── */
  const admin = new Hono();
  admin.use("*", platformAdminOnly);
  admin.get("/", async (c) => c.json(await getUnlockConfig()));
  admin.put("/", async (c) => {
    const body = await c.req.json().catch(() => ({})) as {
      enabled?: boolean; tiers?: UnlockPriceTier[]; minGraphEntities?: number; updatedBy?: string;
    };
    if (body.tiers !== undefined && (!Array.isArray(body.tiers) || body.tiers.length === 0
        || body.tiers.some((tier) => !Number.isSafeInteger(tier?.minWords) || tier.minWords <= 0
          || !Number.isFinite(tier.priceYuan) || tier.priceYuan <= 0))) {
      return c.json({ error: { code: "INVALID_INPUT", message: "tiers 必须包含正整数 minWords 与正数 priceYuan。" } }, 400);
    }
    if (body.minGraphEntities !== undefined && (!Number.isInteger(body.minGraphEntities) || body.minGraphEntities < 0)) {
      return c.json({ error: { code: "INVALID_INPUT", message: "minGraphEntities 必须是非负整数。" } }, 400);
    }
    await updateUnlockConfig({
      enabled: body.enabled,
      tiers: body.tiers,
      minGraphEntities: body.minGraphEntities,
      updatedBy: body.updatedBy ?? "admin",
    });
    return c.json(await getUnlockConfig());
  });
  admin.put("/assets/:assetId", async c => {
    const id = c.req.param("assetId");
    const body = await c.req.json().catch(() => null) as { priceYuan?: unknown } | null;
    const price = body?.priceYuan;
    if (!/^[1-9]\d*$/.test(id) || typeof price !== "number" || !Number.isFinite(price)
        || price < 0 || price > 9999999999.99 || Math.abs(price * 100 - Math.round(price * 100)) > 0.00001) {
      return c.json({ error: { code: "INVALID_INPUT", message: "价格必须是非负金额，最多两位小数。" } }, 400);
    }
    const rows = await queryStrict(`UPDATE asset SET unlock_price_yuan=$2,updated_at=now()
      WHERE id=$1 AND type='book' RETURNING id::text`, [id, price]);
    if (!rows.length) return c.json({ error: { code: "NOT_FOUND", message: "资产不存在。" } }, 404);
    return c.json({ assetId: id, priceYuan: price });
  });
  app.route("/api/v1/admin/book-unlock-config", admin);
}
