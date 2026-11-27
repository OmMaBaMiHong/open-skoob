import type { Hono } from "hono";
import { queryStrict, readUserAvatar } from "@skoob/core/db";
import { SkillAssetIdsSchema, type PersonaEvolution } from "@skoob/engine-contracts";
import { identityOf } from "./auth-context.js";
import { GeneralAgentError } from "@skoob/core/db";

/** 选用时才读正文；公开/本人权限与订阅无关，身份始终使用资产数字 ID。 */
export async function loadPersonaContext(ownerId: string, assetId: string) {
  if (!SkillAssetIdsSchema.safeParse([assetId]).success) throw new GeneralAgentError("CAPABILITY_FORBIDDEN", "智能体编号无效", 403);
  const [asset] = await queryStrict<{ title: string }>(
    `SELECT title FROM asset WHERE id=$1 AND type IN ('agent','setting')
      AND (creator_user_id=$2 OR (visibility='public' AND review_status='approved'))`, [assetId, ownerId]);
  if (!asset) throw new GeneralAgentError("CAPABILITY_FORBIDDEN", "智能体不存在或不可访问", 403);
  const files = await queryStrict<{ path: string; content: string }>(
    `SELECT path,content FROM asset_content WHERE asset_id=$1
      AND path IN ('template-resource.json','ARCHETYPE.md','template.md','SETTING.md') ORDER BY path`, [assetId]);
  if (!files.some(file => file.content.trim())) throw new GeneralAgentError("CAPABILITY_CONTENT_MISSING", "智能体资料尚未完善", 409);
  const [card] = await queryStrict<{ stage: PersonaEvolution["stage"] }>("SELECT evolution_stage AS stage FROM agent_catalog WHERE asset_id=$1", [assetId]);
  return { assetId, name: asset.title, files, evolution: { stage: card?.stage ?? null, missing: [] } };
}

export function registerPersonaDirectory(app: Hono) {
  app.get("/api/v1/personas", async c => {
    const started = performance.now();
    const { userId } = await identityOf(c);
    const [cards, avatar] = await Promise.all([
      queryStrict<{ assetId: string; slug: string; name: string; summary: string; kind: string;
        stage: PersonaEvolution["stage"]; version: number | null; skillAssetIds: string[]; capabilities: string[] | null; advisor: boolean | null }>(
        `SELECT asset_id::text AS "assetId",slug,name,summary,kind,evolution_stage AS stage,
          resource_version AS version,skill_asset_ids AS "skillAssetIds",audit_report->'capabilityAssessment'->'checks' AS capabilities,
          (audit_report->>'purpose')='advisor' AS advisor FROM agent_catalog
          WHERE status='ready' AND asset_id IS NOT NULL
          AND ((visibility='public' AND review_status='approved') OR creator_user_id=$1)
          ORDER BY id`, [userId]),
      userId ? readUserAvatar(userId) : Promise.resolve(null),
    ]);
    const personas = cards.map(card => ({ ...card, evolution: { stage: card.stage, missing: [] },
      ref: card.version ? { kind: "template-resource", id: `template-resource:${card.assetId}:${card.version}` }
        : { kind: "persona", id: card.assetId } }));
    c.header("Cache-Control", "private, no-store");
    c.header("Server-Timing", `directory;dur=${(performance.now() - started).toFixed(1)}`);
    return c.json({ personas: [
      ...(avatar ? [{ name: avatar.name, summary: avatar.bio, kind: "user", evolution: avatar.profileExtra.evolution,
        skillAssetIds: avatar.profileExtra.skillAssetIds ?? [], disabled: !avatar.enabled, ref: { kind: "user-agent", id: avatar.uid } }] : []),
      ...personas,
    ] });
  });

  /** 智能体详情：目录卡是瘦身版，点开详情按资产 ID 补全画像正文。公开+过审或本人可见。 */
  app.get("/api/v1/personas/:assetId", async c => {
    const { userId } = await identityOf(c);
    const assetId = c.req.param("assetId");
    if (!SkillAssetIdsSchema.safeParse([assetId]).success) return c.json({ error: "CAPABILITY_FORBIDDEN", message: "智能体编号无效" }, 403);
    const [card] = await queryStrict<{ assetId: string; slug: string; name: string; summary: string; kind: string;
      stage: PersonaEvolution["stage"]; skillAssetIds: string[]; tags: string[]; graphId: string | null }>(
      `SELECT asset_id::text AS "assetId",slug,name,summary,kind,evolution_stage AS stage,
        skill_asset_ids AS "skillAssetIds",tags,graph_id AS "graphId" FROM agent_catalog
        WHERE status='ready' AND asset_id=$1
        AND ((visibility='public' AND review_status='approved') OR creator_user_id=$2)`, [assetId, userId]);
    if (!card) return c.json({ error: "NOT_FOUND", message: "智能体不存在或不可访问" }, 404);
    const files = await queryStrict<{ path: string; content: string }>(
      `SELECT path,content FROM asset_content WHERE asset_id=$1
        AND path IN ('ARCHETYPE.md','SETTING.md','template.md','template-resource.json') ORDER BY path`, [assetId]);
    return c.json({ ...card, evolution: { stage: card.stage, missing: [] }, files });
  });
}
