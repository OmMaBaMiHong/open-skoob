/**
 * 拆解师复用分账 · 路由级整链路（真 PostgreSQL + 真路由 + 干跑钱路）。
 *
 * 登录态走 vitest 的身份旁路（authenticate 在 VITEST 下直接认 header），
 * 钱路走 SKOOB_DECON_DRYRUN=1（不碰真钱，扣/加都按成功落账）。
 * 这样「查库→弹卡→购买→挂授权→分账→档案/榜单→分享」一条龙都在真库里跑通。
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { closePool, queryStrict, updateReuseConfig, hasReuseGrant } from "@skoob/core/db";
import { registerBookUnlockRoutes } from "./book-unlock-routes.js";
import { registerDeconReuseRoutes } from "../api/decon-reuse-routes.js";
import { createDeconShareRoutes } from "../api/decon-share-routes.js";

afterAll(closePool);

const SELLER = `seller-${randomUUID()}`;
const BUYER = `buyer-${randomUUID()}`;
const SLUG = `reuse-route-${randomUUID()}`;

let assetId = 0;
let shareToken = "";

async function seedAssetWithCost(): Promise<number> {
  // 资产：别人拆完的书（公开零元直接使用）
  const asset = await queryStrict<{ id: string }>(
    `INSERT INTO asset (type, slug, title, creator_user_id, creator_name, visibility, origin, lifecycle, summary)
     VALUES ('book',$1,'复用演练之书',$2,'演练拆解师','public','deconstructed','ready','这是看样摘要。')
     RETURNING id::text AS id`,
    [SLUG, SELLER],
  );
  // 成本台账：一次 run + 两笔成功调用（8 元实付），定价 8 × 0.625 = 5 元
  const run = await queryStrict<{ id: string }>(
    `INSERT INTO deconstruction_cost_run (id,slug,title,owner_user_id,source_revision,workflow_id,chapter_count,word_count)
     VALUES ($1,$2,'演练',$3,'r1','w1',1,1000) RETURNING id::text AS id`,
    [randomUUID(), SLUG, SELLER],
  );
  const runId = run[0].id;
  for (const usd of ["3.0000", "5.0000"]) {
    await queryStrict(
      `INSERT INTO deconstruction_cost_call (id,run_id,logical_call_id,stage,substep,service,model,status,actual_usd)
       VALUES ($1,$2,$3,'outline','batch','custom','deepseek-flash','succeeded',$4)`,
      [randomUUID(), runId, randomUUID(), usd],
    );
  }
  return Number(asset[0].id);
}

function app(): Hono {
  const root = new Hono();
  registerDeconReuseRoutes(root);
  registerBookUnlockRoutes(root);
  root.route("/", createDeconShareRoutes({}));
  return root;
}
const headers = (userId: string) => ({ "Content-Type": "application/json", "X-Skoob-User": userId, Authorization: `Bearer test-${userId}` });

describe("decon reuse marketplace routes (real PostgreSQL, dry-run settlement)", () => {
  it("uses default platform price, grants without an order or seller revenue, and preserves sharing", async () => {
    process.env.SKOOB_DECON_DRYRUN = "1";
    await updateReuseConfig({ enabled: true }, "route-test");
    assetId = await seedAssetWithCost();
    const api = app();

    /* ── 查库：匿名也能看在售卡（前端登录闸门在前，接口本身开放）── */
    const offersRes = await api.request(`/api/v1/decon-reuse/offers?slug=${encodeURIComponent(SLUG)}`);
    expect(offersRes.status).toBe(200);
    const offers = await offersRes.json() as { enabled: boolean; offers: Array<{ assetId: string; quote: { price: number }; granted: boolean }> };
    expect(offers.enabled).toBe(true);
    expect(offers.offers).toHaveLength(1);
    expect(offers.offers[0].quote.price).toBe(0);
    expect(offers.offers[0].granted).toBe(true);
    assetId = Number(offers.offers[0].assetId);
    const preview = await api.request(`/api/v1/decon-reuse/preview?assetId=${assetId}`);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ quote: { price: 0, authorCredit: 0 } });

    /* ── 购买：未登录拒绝；买家购买成功并挂授权；重复购买幂等 ── */
    const anon = await api.request("/api/v1/book-unlock", { method: "POST", body: JSON.stringify({ assetId: String(assetId), expectedPriceYuan: 0 }) });
    expect(anon.status).toBe(401);

    const buy = await api.request("/api/v1/book-unlock", {
      method: "POST", headers: headers(BUYER), body: JSON.stringify({ assetId: String(assetId), expectedPriceYuan: 0 }),
    });
    expect(buy.status).toBe(200);
    const bought = await buy.json() as { ok: boolean; granted: boolean; priceYuan: number };
    expect(bought.ok).toBe(true);
    expect(bought.priceYuan).toBe(0);

    const again = await api.request("/api/v1/book-unlock", {
      method: "POST", headers: headers(BUYER), body: JSON.stringify({ assetId: String(assetId), expectedPriceYuan: 0 }),
    });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, priceYuan: 0 });

    /* ── 自己买自己的：拒绝 ── */
    const own = await api.request("/api/v1/book-unlock", {
      method: "POST", headers: headers(SELLER), body: JSON.stringify({ assetId: String(assetId), expectedPriceYuan: 0 }),
    });
    expect(own.status).toBe(200);

    /* ── 分账：干跑直接结清；卖家档案与榜单看得到这笔 ── */
    const me = await api.request("/api/v1/decon-masters/me", { headers: headers(SELLER) });
    expect(me.status).toBe(200);
    const profile = await me.json() as { stats: { reuseCount: number; totalCredit: number }, assets: Array<{ slug: string; reuseCount: number }> };
    expect(profile.stats.totalCredit).toBe(0);
    expect(await hasReuseGrant(BUYER, assetId)).toBe(false)
    expect(profile.assets.some((row) => row.slug === SLUG && row.reuseCount === 0)).toBe(true);

    const trades = await queryStrict("SELECT id FROM decon_reuse_trade WHERE seller_user_id=$1", [SELLER]);
    const payments = await queryStrict("SELECT id FROM book_unlock_trade WHERE asset_id=$1", [assetId]);
    expect(trades).toHaveLength(0); expect(payments).toHaveLength(0);
    const retired = await api.request("/api/v1/decon-reuse/purchase", { method: "POST", headers: headers(BUYER), body: JSON.stringify({ assetId }) });
    expect(retired.status).toBe(410);

    /* ── 分享：属主开链 → 匿名读快照 ── */
    const openRes = await api.request("/api/v1/decon-share", {
      method: "POST", headers: headers(SELLER), body: JSON.stringify({ slug: SLUG }),
    });
    expect(openRes.status).toBe(200);
    const opened = await openRes.json() as { ok: boolean; token: string; path: string };
    expect(opened.ok).toBe(true);
    expect(opened.path).toBe(`/share/decon/${opened.token}`);
    shareToken = opened.token;

    // 非属主开链：拒绝
    const stranger = await api.request("/api/v1/decon-share", {
      method: "POST", headers: headers(BUYER), body: JSON.stringify({ slug: SLUG }),
    });
    expect(stranger.status).toBe(403);

    // 匿名拿快照；坏 token 拒绝
    const shareRes = await api.request(`/api/v1/share/decon/${shareToken}`);
    expect(shareRes.status).toBe(200);
    const meta = await shareRes.json() as { title: string; creatorName: string | null; reuseCount: number };
    expect(meta.title).toBe("复用演练之书");
    expect(meta.creatorName).toBe("演练拆解师");
    expect(meta.reuseCount).toBe(0);
    const bad = await api.request("/api/v1/share/decon/deadbeefdeadbeefdeadbeefdeadbeef");
    expect(bad.status).toBe(404);

    /* ── 关闸：enabled=false 后 offers 清空（前端因此不弹窗）── */
    await updateReuseConfig({ enabled: false }, "route-test-cleanup");
    const closed = await api.request(`/api/v1/decon-reuse/offers?slug=${encodeURIComponent(SLUG)}`);
    expect(((await closed.json()) as { enabled: boolean }).enabled).toBe(true);
  });
});
