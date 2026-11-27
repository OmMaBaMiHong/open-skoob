import { GeneralAgentError, requirePool, readUser, readBook, canWriteBook } from "@skoob/core/db";
import { resolvePromptReferences, type NovelCreationIntent } from "@skoob/core";
import { loadMembershipSnapshot } from "../membership.js";
import { featureRequirement, featureAccessAllowed } from "../feature-registry.js";
import { isTemplateResourceId, loadTemplateResourceContext } from "../template-resource-context.js";
import { TEMPLATE_MODE_IDS } from "../book-source-template.js";
import { readNovelSourceSelections } from "../novel-source-service.js";
import { authorizeExpertTeam } from "./expert-team-tools.js";

/** Durable workers use the authenticated owner's current account and membership mirror,
 * never a browser bearer token copied into the task. */
export async function authorizeGeneralCreation(ownerId: string, intent: NovelCreationIntent, bookId?: string,
  authorizeCloud?: (ownerId: string, ref: string) => Promise<unknown>) {
  const owner = await readUser(ownerId);
  if (!owner || owner.status !== "active") throw new GeneralAgentError("ACCOUNT_UNAVAILABLE", "账号当前不可启动创作", 403);
  if (intent.strategy === "simulate") {
    const need = await featureRequirement("novel.simulate");
    if (need !== null && need !== "login") {
      const access = await loadMembershipSnapshot(ownerId);
      if (access.stale) throw new GeneralAgentError("MEMBERSHIP_REFRESH_REQUIRED", "请刷新会员状态后继续启动天衍仿真", 403);
      if (!featureAccessAllowed(need, access)) throw new GeneralAgentError("MEMBER_REQUIRED", "天衍仿真需要相应会员权益，可选择快速创作", 403);
    }
  }
  if (intent.promptRefs?.length) await resolvePromptReferences(intent.promptRefs);
  const book = bookId ? await readBook(bookId) : null;
  const writable = !!book && (book.ownerUserId === ownerId || await canWriteBook(book.id, ownerId).catch(() => false));
  const snapshots = writable && Array.isArray(book!.config.templateResourceSnapshots)
    ? book!.config.templateResourceSnapshots as Array<{ id: string }> : [];
  for (const slug of intent.templateIds) {
    if (slug.startsWith("cloud:") && authorizeCloud) { await authorizeCloud(ownerId, slug); continue; }
    if (TEMPLATE_MODE_IDS.some(mode => mode === slug)) continue;
    if (isTemplateResourceId(slug)) {
      if (!snapshots.some(snapshot => snapshot.id === slug)) await loadTemplateResourceContext(slug, ownerId);
      continue;
    }
    if (slug.startsWith("novel-source-")) {
      const [source] = await readNovelSourceSelections([slug]);
      if (!source) throw new GeneralAgentError("TEMPLATE_UNAVAILABLE", "所选母本尚未发布");
      await authorizeExpertTeam(ownerId, source.graphId);
      continue;
    }
    const result = await requirePool().query("SELECT id,creator_user_id,visibility,review_status FROM asset WHERE slug=$1 AND type='skill'", [slug]);
    if (result.rows.length !== 1) throw new GeneralAgentError("TEMPLATE_UNAVAILABLE", "模板不存在或引用不明确，请重新选择");
    const asset = result.rows[0];
    if (asset.creator_user_id !== ownerId && !(asset.visibility === "public" && asset.review_status === "approved")) {
      const subscription = await requirePool().query("SELECT asset_id FROM user_asset_subscription WHERE user_id=$1 AND asset_id=$2 AND enabled", [ownerId, asset.id]);
      if (!subscription.rowCount) throw new GeneralAgentError("TEMPLATE_FORBIDDEN", "该模板当前不可访问", 403);
    }
  }
}
