import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { closePool, queryStrict } from "../db/pool.js";
import {
  getReuseConfig, updateReuseConfig,
  reuseCostForSlug, quoteReuse,
  createReuseTrade, markTradeCompleted, markTradeCreditFailed, requeueFailedTrade,
  getReuseTrade, unsettledTrades, sellerStats, reuseLeaderboard,
  grantReuse, hasReuseGrant, listReuseGrantsByUser, reuseCountForAsset,
} from "../db/decon-reuse-store.js";

afterAll(closePool);

/** 往成本台账塞一行调用（直接插行，绕过收据导入——本用例只关心聚合口径）。 */
async function seedCostCall(runId: string, actualUsd: string, opts: { status?: string; voided?: boolean } = {}) {
  await queryStrict(
    `INSERT INTO deconstruction_cost_call
       (id, run_id, logical_call_id, stage, substep, service, model, status, voided, actual_usd)
     VALUES ($1,$2,$3,'outline','batch','custom','deepseek-flash',$4,$5,$6)`,
    [randomUUID(), runId, randomUUID(), opts.status ?? "succeeded", opts.voided ?? false, actualUsd],
  );
}

describe("decon reuse marketplace (real PostgreSQL)", () => {
  it("prices by config over cost ledger, settles a trade, and grants once", async () => {
    const slug = `reuse-${randomUUID()}`;
    const seller = `seller-${randomUUID()}`;
    const buyer = `buyer-${randomUUID()}`;
    // 资产 id 每轮随机：测试 schema 跨轮复用，固定 id 会撞上一轮的残留授权
    const assetId = Math.floor(Math.random() * 1_000_000_000) + 1_000_000;

    /* ── 配置：先钉到已知基准（测试 schema 跨轮复用，出厂默认不可假设）── */
    const base = await updateReuseConfig(
      { enabled: false, reusePriceRatio: 0.625, authorShareRatio: 0.8, minReusePrice: 0.5, costBasis: "actual" },
      "test",
    );
    expect(base.enabled).toBe(false);
    expect(base.reusePriceRatio).toBeCloseTo(0.625);
    expect(base.authorShareRatio).toBeCloseTo(0.8);
    expect(base.minReusePrice).toBeCloseTo(0.5);

    const updated = await updateReuseConfig({ enabled: true }, "test");
    expect(updated.enabled).toBe(true);
    await expect(updateReuseConfig({ authorShareRatio: 1 }, "test")).rejects.toThrow();
    await expect(updateReuseConfig({ reusePriceRatio: 0 }, "test")).rejects.toThrow();

    /* ── 定价：成本聚合只算成功未作废的调用；比例与最低价按配置 ── */
    const { createCostRun } = await import("../db/deconstruction-cost-store.js");
    const runId = await createCostRun({
      slug, title: "复用定价测试", ownerUserId: seller,
      sourceRevision: "r1", workflowId: "w1", chapterCount: 1, wordCount: 100,
    });
    await seedCostCall(runId, "6.0000");
    await seedCostCall(runId, "4.0000");
    await seedCostCall(runId, "100.0000", { status: "failed" });
    await seedCostCall(runId, "100.0000", { voided: true });
    const cost = await reuseCostForSlug(slug, "actual");
    expect(cost).toBeCloseTo(10);

    // 10 × 0.625 = 6.25；作者 80% = 5；平台尾差 = 1.25
    const quote = quoteReuse(cost, updated);
    expect(quote.price).toBeCloseTo(6.25);
    expect(quote.authorCredit).toBeCloseTo(5);
    expect(quote.platformFee).toBeCloseTo(1.25);
    // 低于最低价时托底
    const tiny = quoteReuse(0.1, updated);
    expect(tiny.price).toBeCloseTo(0.5);

    /* ── 交易：建单 → 待结清可见 → 结清；credit_failed 单独成态 ── */
    const tradeId = await createReuseTrade({
      assetId, assetSlug: slug,
      buyerUserId: buyer, sellerUserId: seller, quote,
      note: "decon-reuse trade test",
    });
    const fresh = await getReuseTrade(tradeId);
    expect(fresh).toMatchObject({
      status: "paid_pending_credit", buyer_user_id: buyer, seller_user_id: seller,
    });
    expect(Number(fresh?.price)).toBeCloseTo(6.25);

    await markTradeCreditFailed(tradeId);
    expect((await unsettledTrades(100)).some((row) => row.id === tradeId)).toBe(true);
    // credit_failed 不能直接翻 completed——必须先重新排队再补加款（状态机单向）
    await markTradeCompleted(tradeId);
    expect((await getReuseTrade(tradeId))?.status).toBe("credit_failed");
    await requeueFailedTrade(tradeId);
    expect((await getReuseTrade(tradeId))?.status).toBe("paid_pending_credit");

    const okId = await createReuseTrade({
      assetId, assetSlug: slug,
      buyerUserId: `buyer2-${randomUUID()}`, sellerUserId: seller, quote,
    });
    await markTradeCompleted(okId);
    expect((await getReuseTrade(okId))?.status).toBe("completed");
    const okId2 = await createReuseTrade({
      assetId, assetSlug: slug,
      buyerUserId: `buyer3-${randomUUID()}`, sellerUserId: seller, quote,
    });
    await markTradeCompleted(okId2);

    /* ── 授权：挂名下唯一，重复购买被 UNIQUE 挡住 ── */
    expect(await grantReuse({ assetId, assetSlug: slug, userId: buyer, tradeId })).toBe(true);
    expect(await grantReuse({ assetId, assetSlug: slug, userId: buyer, tradeId })).toBe(false);
    expect(await hasReuseGrant(buyer, assetId)).toBe(true);
    expect(await hasReuseGrant(`nobody-${randomUUID()}`, assetId)).toBe(false);
    // 真实流程每笔成交都会挂授权——buyer2/buyer3 也挂上，凑齐 3 个复用者
    await grantReuse({ assetId, assetSlug: slug, userId: "buyer2-g", tradeId: okId });
    await grantReuse({ assetId, assetSlug: slug, userId: "buyer3-g", tradeId: okId2 });
    expect(await reuseCountForAsset(assetId)).toBe(3);
    const grants = await listReuseGrantsByUser(buyer);
    expect(grants.some((row) => Number(row.asset_id) === assetId)).toBe(true);

    /* ── 拆解师统计与榜单：次数算全部流水，分成只算结清 ── */
    const stats = await sellerStats(seller);
    expect(stats.reuseCount).toBe(3);
    // trade(credit_failed, 5) 不计入；okId + okId2 各 5 → 10
    expect(stats.totalCredit).toBeCloseTo(10);
    const board = await reuseLeaderboard("all", 100);
    const mine = board.find((row) => row.sellerUserId === seller);
    expect(mine?.reuseCount).toBe(3);
    expect(mine?.totalCredit).toBeCloseTo(10);

    /* ── 还原总开关，避免影响同 schema 的其他用例 ── */
    await updateReuseConfig({ enabled: false }, "test-cleanup");
  });
});
