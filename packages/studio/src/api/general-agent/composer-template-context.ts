import { readCreativeStyle } from "@skoob/core/db";
import { creativeStyleGuidance } from "@skoob/core/creative-styles/creative-styles";
import { loadTemplateResourceContext, parseTemplateResourceId } from "../template-resource-context.js";

/** One fixed reference format; its stored resource type decides how it is read. */
export async function loadComposerTemplateContext(id: string, ownerId: string) {
  const { assetId, version } = parseTemplateResourceId(id);
  const style = await readCreativeStyle(assetId, version, ownerId);
  if (style) return { id, assetId, version, type: "creative_style" as const, name: style.title,
    content: creativeStyleGuidance(style, "text") || `选定创作风格：${style.title}；适用输出为${style.outputModalities.join("、")}。没有文字文风片段，不能将案例封面当成小说正文规则。`, profile: undefined };
  return loadTemplateResourceContext(id, ownerId);
}
