import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { z } from "zod";
import { getPool, queryStrict } from "@skoob/core/db";
import { identityOf } from "./auth-context.js";
import { isLocalService } from "./runtime-env.js";
import { CloudLedgerUnavailable, cloudLedgerRequest } from "./ledger-cloud.js";
import { readTemplateResource, saveTemplateResource, type TemplateResourceGraph } from "./template-resource-store.js";
import { payPredefinedReward, quotePredefinedReward } from "./sub2api-balance.js";

export interface TemplateBountyRow {
  asset_id: string; type: "genre" | "agent"; amount_yuan: string;
  winner_resource_id: string | null; winner_user_id: string | null; paid_at: Date | null;
}
export async function listTemplateBounties(signal?: AbortSignal): Promise<TemplateBountyRow[]> {
  if (isLocalService()) {
    const { status, body } = await cloudLedgerRequest("/api/v1/template-bounties", { signal });
    if (status !== 200) throw new CloudLedgerUnavailable(body?.error?.message);
    return body.bounties as TemplateBountyRow[];
  }
  return queryStrict("SELECT asset_id::text,type,amount_yuan::text,winner_resource_id::text,winner_user_id,paid_at FROM template_bounty", []);
}
export async function templateBountyState(assetId: string, userId: string | null) {
  if (isLocalService()) {
    const { status, body } = await cloudLedgerRequest(`/api/v1/template-bounties/${assetId}`);
    if (status !== 200) throw new CloudLedgerUnavailable(body?.error?.message);
    return (body.bounty ?? undefined) as { amountYuan: number; status: string } | undefined;
  }
  const [row] = await queryStrict<TemplateBountyRow>("SELECT asset_id::text,type,amount_yuan::text,winner_resource_id::text,winner_user_id,paid_at FROM template_bounty WHERE asset_id=$1", [assetId]);
  if (!row) return undefined;
  return { amountYuan: Number(row.amount_yuan), status: !row.winner_resource_id ? "eligible"
    : row.winner_user_id !== userId ? "taken" : row.paid_at ? "paid" : "pending" };
}

/** A shell pays once for a verified public revision; its registration is never the completion proof. */
export async function claimTemplateBounty(assetId: string, resourceId: string, userId: string) {
  if (!/^[1-9]\d*$/u.test(userId) || !Number.isSafeInteger(Number(userId))) throw new Error("领奖需要有效的中转站账号。");
  if (isLocalService()) {
    const local = await readTemplateResource(resourceId, userId);
    if (!local || local.ownerId !== userId || local.visibility !== "public" || local.reviewStatus !== "approved"
      || local.bundle.sourceId !== `bounty:${assetId}`) throw new Error("须完成此任务的模板正文并公开后才能领奖。");
    // 成稿先登记到云端（云端资产才是领奖事实），再用云端 resourceId 领奖。
    const report = await cloudLedgerRequest(`/api/v1/template-bounties/${assetId}/report`, { method: "POST", body: { bundle: local.bundle } });
    if (report.status !== 200) throw new Error(report.body?.error?.message ?? "云端模板登记失败，请重试。");
    const claim = await cloudLedgerRequest(`/api/v1/template-bounties/${assetId}/reward`, { method: "POST", body: { resourceId: report.body.resourceId } });
    if (claim.status === 200) return claim.body.bounty as { amountYuan: number; status: string };
    throw new Error(claim.body?.error?.message ?? "尚未满足领奖条件。");
  }
  const resource = await readTemplateResource(resourceId, userId);
  if (!resource || resource.ownerId !== userId || resource.visibility !== "public" || resource.reviewStatus !== "approved"
    || resource.bundle.sourceId !== `bounty:${assetId}`) throw new Error("须完成此任务的模板正文并公开后才能领奖。");
  const pool = getPool();
  if (!pool) throw new Error("奖励登记暂不可用。");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const bounty = (await client.query<TemplateBountyRow>("SELECT asset_id::text,type,amount_yuan::text,winner_resource_id::text,winner_user_id,paid_at FROM template_bounty WHERE asset_id=$1 FOR UPDATE", [assetId])).rows[0];
    const shell = (await client.query<{ title: string }>("SELECT title FROM asset WHERE id=$1", [assetId])).rows[0];
    const current = (await client.query<{ version: number; visibility: string; review_status: string; creator_user_id: string }>("SELECT version,visibility,review_status,creator_user_id FROM asset WHERE id=$1 FOR UPDATE", [resourceId])).rows[0];
    if (!bounty || bounty.type !== resource.type || shell?.title !== resource.name || current?.creator_user_id !== userId
      || current.version !== resource.version || current.visibility !== "public" || current.review_status !== "approved") throw new Error("模板版本、归属或公开状态不符合领奖要求。");
    if (!bounty.winner_resource_id) await client.query(`UPDATE template_bounty SET winner_resource_id=$2,winner_user_id=$3,
      winner_version=$4,winner_revision=$5,redeem_code=$6,claimed_at=now() WHERE asset_id=$1 AND winner_resource_id IS NULL`,
    [assetId, resourceId, userId, resource.version, resource.revision, `skoob-template-bounty-${randomUUID()}`]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
  finally { client.release(); }
  const state = await templateBountyState(assetId, userId);
  if (state?.status !== "pending") return state;
  try {
    const [unpriced] = await queryStrict<{ amount_yuan: string; credit_amount: string | null }>("SELECT amount_yuan::text,credit_amount::text FROM template_bounty WHERE asset_id=$1 AND winner_user_id=$2", [assetId, userId]);
    if (unpriced && unpriced.credit_amount === null) {
      const quote = await quotePredefinedReward(Number(unpriced.amount_yuan));
      await queryStrict("UPDATE template_bounty SET credit_amount=$3,gateway_origin=$4 WHERE asset_id=$1 AND winner_user_id=$2 AND credit_amount IS NULL", [assetId, userId, quote.amount, quote.origin]);
    }
    const [reward] = await queryStrict<{ credit_amount: string; redeem_code: string; gateway_origin: string; amount_yuan: string }>("SELECT credit_amount::text,redeem_code,gateway_origin,amount_yuan::text FROM template_bounty WHERE asset_id=$1 AND winner_user_id=$2 AND paid_at IS NULL", [assetId, userId]);
    if (reward) {
      await payPredefinedReward({ userId, amount: Number(reward.credit_amount), code: reward.redeem_code,
        origin: reward.gateway_origin, notes: `Skoob 模板征稿奖赏 ¥${reward.amount_yuan}` });
      await queryStrict("UPDATE template_bounty SET paid_at=now(),last_error=NULL WHERE asset_id=$1 AND winner_user_id=$2", [assetId, userId]);
    }
  } catch {
    await queryStrict("UPDATE template_bounty SET last_error='中转站入账未确认，请重试到账' WHERE asset_id=$1 AND winner_user_id=$2 AND paid_at IS NULL", [assetId, userId]);
  }
  return templateBountyState(assetId, userId);
}

export function registerTemplateBountyRoutes(app: Hono, options: { graph?: () => Promise<TemplateResourceGraph> } = {}) {
  const Id = z.string().regex(/^[1-9]\d{0,18}$/u).refine(value => /^[1-9]\d{0,18}$/u.test(value) && BigInt(value) <= 9223372036854775807n);
  app.get("/api/v1/template-bounties", async c => {
    try { return c.json({ bounties: await listTemplateBounties() }); }
    catch (cause) {
      if (cause instanceof CloudLedgerUnavailable) return c.json({ error: { code: "CLOUD_UNAVAILABLE", message: cause.message } }, 502);
      throw cause;
    }
  });
  if (!isLocalService()) {
    const Report = z.object({ bundle: z.record(z.unknown()) }).strict();
    app.post("/api/v1/template-bounties/:id/report", async c => {
      const { userId } = await identityOf(c);
      if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
      const id = c.req.param("id");
      const parsed = Report.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success || !Id.safeParse(id).success) return c.json({ error: "INVALID_REPORT" }, 400);
      const bundle = parsed.data.bundle as { sourceId?: string };
      if (bundle.sourceId !== `bounty:${id}`) return c.json({ error: { code: "INVALID_BOUNTY", message: "成稿须保留征稿任务来源。" } }, 409);
      if (!options.graph) return c.json({ error: { code: "GRAPH_UNAVAILABLE", message: "模板图谱尚未就绪。" } }, 503);
      const result = await saveTemplateResource(parsed.data.bundle as never, { ownerId: userId, creatorName: `客户端上报 · 用户${userId}`, official: false, draft: false, graph: options.graph });
      if (!result.ok) return c.json({ error: { code: result.code, message: result.message } }, result.status);
      const assetId = result.resource.assetId;
      if (!assetId) return c.json({ error: { code: "TEMPLATE_ASSET_MISSING", message: "模板已保存但缺少资产锚点。" } }, 500);
      await queryStrict("UPDATE asset SET visibility='public',review_status='approved',review_reason=NULL WHERE id=$1", [assetId]);
      return c.json({ resourceId: assetId });
    });
  }
  app.get("/api/v1/template-bounties/:id", async c => {
    const id = c.req.param("id");
    if (!Id.safeParse(id).success) return c.json({ error: "INVALID_BOUNTY_ID" }, 400);
    try { return c.json({ bounty: await templateBountyState(id, (await identityOf(c)).userId) }); }
    catch (cause) {
      if (cause instanceof CloudLedgerUnavailable) return c.json({ error: { code: "CLOUD_UNAVAILABLE", message: cause.message } }, 502);
      throw cause;
    }
  });
  const Claim = z.object({ resourceId: Id }).strict();
  app.post("/api/v1/template-bounties/:id/reward", async c => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
    const parsed = Claim.safeParse(await c.req.json().catch(() => null));
    const id = c.req.param("id");
    if (!parsed.success || !Id.safeParse(id).success) return c.json({ error: "INVALID_CLAIM" }, 400);
    try { return c.json({ bounty: await claimTemplateBounty(id, parsed.data.resourceId, userId) }); }
    catch (error) {
      if (error instanceof CloudLedgerUnavailable) return c.json({ error: { code: "CLOUD_UNAVAILABLE", message: error.message } }, 502);
      return c.json({ error: { code: "NOT_READY", message: error instanceof Error ? error.message : "尚未满足领奖条件。" } }, 409);
    }
  });
}
