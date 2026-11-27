import { ApiError } from "./errors.js";
import { createSkillRegistry, parseSkillManifest, UnifiedBookSkillSchema, type CapabilitySkillManifest } from "@skoob/core";
import { queryStrict } from "@skoob/core/db";
import { currentIdentity, hasEntitlementInContext } from "./auth-context.js";
import { readNovelSourceCreationContexts, renderNovelSourceCreationContexts } from "./novel-source-service.js";
import { assertGraphAccessForUser } from "./resource-access.js";
import { TEMPLATE_MODE_IDS } from "./book-source-template.js";
import { readSourceCasts, remixModeOf, renderSourceCast } from "./remix-branches.js";
import { isTemplateResourceId, templateResourceGuidance, type TemplateResourceContext } from "./template-resource-context.js";

const modes = new Set<string>(TEMPLATE_MODE_IDS);

/** Resolve selected IDs exactly. Never guess a source from its display title. */
export async function loadCreationTemplateSkills(ids: readonly string[], userId = currentIdentity().userId,
  loadCloud?: (owner: string, id: string) => Promise<CapabilitySkillManifest>,
  snapshots: readonly TemplateResourceContext[] = []): Promise<CapabilitySkillManifest[]> {
  const builtin = createSkillRegistry();
  const skills: CapabilitySkillManifest[] = [];
  for (const id of new Set(ids)) {
    if (isTemplateResourceId(id)) {
      skills.push(await templateResourceGuidance(id, userId, snapshots.find(snapshot => snapshot.id === id)));
      continue;
    }
    if (modes.has(id) || builtin.getSkill(id)) continue;
    if (!userId) throw new ApiError(400, "TEMPLATE_UNAVAILABLE", "请登录后使用拆书模板。");
    if (id.startsWith("cloud:")) {
      if (!loadCloud) throw new ApiError(400,"TEMPLATE_UNAVAILABLE","云端模板加载器不可用，请刷新后重试。");
      const skill = await loadCloud(userId,id);
      skills.push(skill);
      continue;
    }
    const isNovelSource = id.startsWith("novel-source-");
    const rows = await queryStrict<{id:string;creator_user_id:string|null;visibility:string;review_status:string;required_entitlement:string|null}>(
      "SELECT id::text,creator_user_id,visibility,review_status,required_entitlement FROM asset WHERE type='skill' AND slug=$1", [id]);
    const asset = isNovelSource
      ? (rows.length === 1 ? rows[0] : undefined)
      : rows.find(a => a.creator_user_id === userId) ?? rows.find(a => a.visibility === "public" && a.review_status === "approved");
    if (!asset) {
      throw new ApiError(400, "TEMPLATE_UNAVAILABLE", isNovelSource ? "所选母本尚未发布。" : "所选模板不存在或无权访问，请重新选择已拆完的书。");
    }
    if (!isNovelSource && asset.creator_user_id !== userId && asset.required_entitlement && !await hasEntitlementInContext(asset.required_entitlement)) {
      throw new ApiError(400, "TEMPLATE_UNAVAILABLE", "当前账号没有使用该模板的权益。");
    }
    const files = await queryStrict<{path:string;content:string}>(
      "SELECT path,content FROM asset_content WHERE asset_id=$1 AND path=ANY($2::text[])", [asset.id, isNovelSource ? ["SKILL.md", "novel-skill.json"] : ["SKILL.md"]]);
    if (isNovelSource) {
      const raw = files.find(f => f.path === "novel-skill.json")?.content;
      if (!raw) throw new ApiError(400, "TEMPLATE_UNAVAILABLE", "所选拆书模板的产物缺失，请联系管理员。");
      let parsedSource;
      try {
        parsedSource = UnifiedBookSkillSchema.parse(JSON.parse(raw));
      } catch {
        throw new ApiError(400, "TEMPLATE_UNAVAILABLE", "所选拆书模板的发布内容无效。");
      }
      if (parsedSource.id !== id || parsedSource.kind !== "novel-source" || !parsedSource.sourceBookId) {
        throw new ApiError(400, "TEMPLATE_UNAVAILABLE", "所选拆书模板的发布内容无效。");
      }
      await assertGraphAccessForUser(parsedSource.graphId, userId, true);
    }
    const md = files.find(f => f.path === "SKILL.md")?.content;
    if (!md) throw new ApiError(400, "TEMPLATE_UNAVAILABLE", "所选模板内容缺失，请重新选择模板。");
    let skill = parseSkillManifest(md, "db");
    if (skill.id !== id) throw new ApiError(400, "TEMPLATE_UNAVAILABLE", "模板编号与发布内容不一致，请联系管理员。");
    if (isNovelSource) {
      // 书级拆书成果 + 母本角色名册（按二创模式：同人/续作已分身进名册，魔改/融合作原型）。
      try {
        const [contexts, casts] = await Promise.all([
          readNovelSourceCreationContexts([id]),
          readSourceCasts([id]),
        ]);
        const cast = renderSourceCast(casts, remixModeOf(ids));
        skill = {...skill, body: [skill.body, renderNovelSourceCreationContexts(contexts), cast].filter(Boolean).join("\n\n")};
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new ApiError(503, "SOURCE_CONTEXT_UNAVAILABLE", `母本 ${id} 的核心资料读取失败，已保留选择，请重试：${reason}`);
      }
    }
    skills.push(skill);
  }
  return skills;
}
