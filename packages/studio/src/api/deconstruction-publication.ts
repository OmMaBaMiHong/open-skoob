import type { Hono } from "hono";
import { deconstructionCompletedSql, queryStrict, requirePool } from "@skoob/core/db";
import { identityOf } from "./auth-context.js";
import { DECONSTRUCTION_OWNER_SQL } from "./deconstruction-access.js";
import { templateCloudOrigin } from "./cloud-templates.js";
import { bountyState, claimPredefinedBounty } from "./predefined-book-bounty.js";
import { CloudLedgerUnavailable } from "./ledger-cloud.js";
import { mayEarnWorkPublicationReward, readWorkPublicationReward, reserveWorkPublicationReward, settleWorkPublicationReward, WORK_PUBLICATION_REWARD_YUAN } from "./work-publication-reward.js";

const assetSql = "SELECT id::text,visibility,review_status FROM asset WHERE type='book' AND (id=$1 OR ($1 IS NULL AND (graph_id=$2 OR (graph_id IS NULL AND slug=$3))))";
type Asset = { id: string; visibility: string; review_status: string };
type Task = { ready: boolean; asset_id: string | null; graph_id: string | null; template_only: boolean };

async function readBounty(slug: string, userId: string) {
  try { return await bountyState(slug, userId); }
  catch (cause) { if (!(cause instanceof CloudLedgerUnavailable)) throw cause; return undefined; }
}

export function registerDeconstructionPublicationRoutes(app: Hono) {
  app.get("/api/v1/deconstructions/:slug/publication", async c => {
    c.header("Cache-Control", "private, no-store");
    const { userId } = await identityOf(c);
    const slug = c.req.param("slug");
    const [task] = await queryStrict<Task & { owned: boolean }>(
      `SELECT asset_id::text,graph_id,template_only, (${DECONSTRUCTION_OWNER_SQL}) AS owned, (${deconstructionCompletedSql('bc')}) AS ready FROM book_catalog bc WHERE bc.slug=$2`, [userId, slug]);
    const assets = await queryStrict<Asset>(assetSql, [task?.asset_id ?? null, task?.graph_id ?? slug, slug]);
    const asset = assets.length === 1 ? assets[0] : undefined;
    const isPublic = asset?.visibility === "public" && asset.review_status === "approved";
    if (!isPublic && !task?.owned) return c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "资源不存在或无权访问。" } }, 404);
    const owned = Boolean(task?.owned);
    const canPublish = Boolean(asset && task?.ready);
    const reward = userId && owned && asset && mayEarnWorkPublicationReward(userId)
      ? isPublic ? await readWorkPublicationReward("deconstruction", asset.id, userId)
        : canPublish && !task?.template_only ? { amountYuan: WORK_PUBLICATION_REWARD_YUAN, status: "eligible" } : undefined
      : undefined;
    return c.json({ public: isPublic, canManage: owned, canPublish, cloudUploadAvailable: Boolean(templateCloudOrigin()),
      templateOnly: slug.startsWith("contributed-"), reward, ...(userId && owned ? { bounty: await readBounty(slug, userId) } : {}) });
  });
  app.put("/api/v1/deconstructions/:slug/publication", async c => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
    const body = await c.req.json<{ public?: unknown }>().catch(() => null);
    if (!body || (body.public !== undefined && typeof body.public !== "boolean")) return c.json({ error: { code: "INVALID_INPUT", message: "请指定公开或私有。" } }, 400);
    const publish = body.public ?? true;
    const canEarn = mayEarnWorkPublicationReward(userId);
    const slug = c.req.param("slug");
    const db = await requirePool().connect();
    let publication: { id: string; ready: boolean };
    try {
      await db.query("BEGIN");
      if (publish && canEarn) {
        const { rows: [lease] } = await db.query<{ claimed: boolean }>(`SELECT pg_try_advisory_xact_lock(
          hashtext('skoob:deconstruction'),hashtext($1)) AS claimed`, [slug]);
        if (!lease?.claimed) return c.json({ error: { code: "DECONSTRUCTION_BUSY", message: "拆书任务正在结束，请稍后再公开。" } }, 409);
      }
      const { rows: [task] } = await db.query<Task>(`SELECT asset_id::text,graph_id,template_only,
        (${deconstructionCompletedSql('bc')}) AS ready FROM book_catalog bc WHERE bc.slug=$2 AND (${DECONSTRUCTION_OWNER_SQL}) FOR UPDATE`, [userId, slug]);
      if (!task) return c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "资源不存在或无权访问。" } }, 404);
      const { rows: assets } = await db.query<Asset>(`${assetSql} FOR UPDATE`, [task.asset_id, task.graph_id ?? slug, slug]);
      const asset = assets.length === 1 ? assets[0] : undefined;
      if (!asset) return c.json({ error: { code: "NOT_READY", message: "拆书成果尚未登记，请稍后重试。" } }, 409);
      const isPublic = asset.visibility === "public";
      const alreadyPublished = isPublic && asset.review_status === "approved";
      if (!publish && isPublic) return c.json({ error: { code: "PUBLICATION_IRREVERSIBLE", message: "公开后的拆书成果不能再设为私密。" } }, 409);
      if (publish && !alreadyPublished && !task.ready) return c.json({ error: { code: "NOT_READY", message: "全书章节与资产处理全部完成后才能公开。" } }, 409);
      if (!alreadyPublished) {
        await db.query("UPDATE asset SET visibility=$2,review_status='approved',creator_user_id=COALESCE(creator_user_id,$3),updated_at=now() WHERE id=$1", [asset.id, publish ? "public" : "private", userId]);
        if (publish && !task.template_only && canEarn) {
          if (!task.asset_id) await db.query("UPDATE book_catalog SET asset_id=$2 WHERE slug=$1", [slug, asset.id]);
          await reserveWorkPublicationReward(db, "deconstruction", asset.id, userId);
        }
      }
      publication = { id: asset.id, ready: task.ready };
      await db.query("COMMIT");
    } finally {
      await db.query("ROLLBACK").catch(() => undefined);
      db.release();
    }
    const bounty = publish ? await readBounty(slug, userId) : undefined;
    // Publication remains successful if gateway payment is unavailable; the durable claim can be retried.
    const [firstFinisher, reward] = await Promise.all([
      publish && bounty ? claimPredefinedBounty(slug, userId).catch(() => bounty) : bounty,
      publish && canEarn ? settleWorkPublicationReward("deconstruction", publication.id, userId) : undefined,
    ]);
    return c.json({ public: publish, canManage: true, canPublish: publication.ready, bounty: firstFinisher, reward });
  });
}
