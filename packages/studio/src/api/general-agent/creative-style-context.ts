import { creativeStyleGuidance, type CreativeStyleOutputModality, type CreativeStyleRef } from "@skoob/core/creative-styles/creative-styles";
import { GeneralAgentError, readCreativeStyle } from "@skoob/core/db";

/** Read exact, authorized versions; preview media never decides which output is supported. */
export async function selectedCreativeStyles(ownerId: string, refs: readonly CreativeStyleRef[], modality: CreativeStyleOutputModality,
  read: typeof readCreativeStyle = readCreativeStyle) {
  return Promise.all([...new Map(refs.map(ref => [`${ref.assetId}:${ref.version}`, ref])).values()].map(async ref => {
    const style = await read(ref.assetId, ref.version, ownerId);
    if (!style) throw new GeneralAgentError("CREATIVE_STYLE_NOT_FOUND", "选定风格版本不存在或无权读取，请重新选择。", 404);
    const applicable = style.outputModalities.includes(modality);
    return { ...ref, title: style.title, creationDomains: style.creationDomains, outputModalities: style.outputModalities,
      styleDimensions: style.styleDimensions, applicable, guidance: applicable ? creativeStyleGuidance(style, modality) : "" };
  }));
}

export async function selectedCreativeStyleGuidance(ownerId: string, refs: readonly CreativeStyleRef[], modality: CreativeStyleOutputModality,
  read: typeof readCreativeStyle = readCreativeStyle) {
  return (await selectedCreativeStyles(ownerId, refs, modality, read)).filter(style => style.applicable).map(style => style.guidance).filter(Boolean).join("\n\n");
}
