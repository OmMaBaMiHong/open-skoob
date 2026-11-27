import { z } from "zod";
import { SKILL_APPLICATION_SCENES, SKILL_CREATION_DOMAINS } from "@skoob/engine-contracts";

export const CREATIVE_STYLE_SUBTYPE = "creative_style";
export const CREATIVE_STYLE_FORMAT = "skoob.creative-style.v1";
export const CREATIVE_STYLE_OUTPUT_MODALITIES = ["text", "image", "video"] as const;
export const CREATIVE_STYLE_DIMENSIONS = ["narrative", "writing", "visual", "camera", "editing"] as const;
export const CREATIVE_STYLE_DIMENSION_LABELS = { narrative: "叙事流派", writing: "文字文风", visual: "视觉画风", camera: "镜头语言", editing: "剪辑节奏" } as const;
/** Labels for retained reference families; actual catalog availability comes from DB facets. */
export const CREATIVE_STYLE_VISUAL_FAMILY_LABELS: Readonly<Record<string,string>> = { "2d":"二维", anime:"日漫", "live-action":"真人", clay:"泥偶", chinese:"国风", "3d":"3D" };
export type CreativeStyleOutputModality = typeof CREATIVE_STYLE_OUTPUT_MODALITIES[number];
export type CreativeStyleDimension = typeof CREATIVE_STYLE_DIMENSIONS[number];
const text = z.string().trim().min(1);
export const CreativeStyleRefSchema = z.object({ assetId: z.string().regex(/^[1-9]\d*$/u), version: z.number().int().positive() }).strict();
export type CreativeStyleRef = z.infer<typeof CreativeStyleRefSchema>;
export const CreativeStyleReferenceSchema = CreativeStyleRefSchema;
export type CreativeStyleReference = CreativeStyleRef;
const AttributionSchema = z.object({ label: text, url: text.optional() }).strict();
export const CreativeStyleMediaSchema = z.object({
  type: z.enum(["image", "video"]), objectKey: text.optional(), url: text.optional(),
  posterKey: text.optional(), posterUrl: text.optional(), width: z.number().positive().optional(), height: z.number().positive().optional(),
  title: z.string().optional(), source: AttributionSchema.optional(),
}).strict();
export const CreativeStylePresentationSchema = z.object({
  cover: z.object({ objectKey: text.optional(), url: text.optional(), width: z.number().positive().optional(), height: z.number().positive().optional() }).strict().optional(),
  samples: z.array(CreativeStyleMediaSchema).default([]), media: z.array(CreativeStyleMediaSchema).default([]), attribution: AttributionSchema.optional(),
}).strict();
export type CreativeStylePresentation = z.infer<typeof CreativeStylePresentationSchema>;
export const CreativeStyleConsumptionSchema = z.object({
  text: z.object({ guidance: text }).strict().optional(),
  image: z.object({ prompt: text, negativePrompt: z.string().optional() }).strict().optional(),
  video: z.object({ prompt: text, negativePrompt: z.string().optional() }).strict().optional(),
}).strict();
export const CreativeStyleDefinitionSchema = z.object({
  title: text, summary: z.string().trim().default(""),
  creationDomains: z.array(z.enum(SKILL_CREATION_DOMAINS)).min(1),
  outputModalities: z.array(z.enum(CREATIVE_STYLE_OUTPUT_MODALITIES)).min(1),
  styleDimensions: z.array(z.enum(CREATIVE_STYLE_DIMENSIONS)).default([]),
  themeIds: z.array(text).default([]), visualFamilies: z.array(text).default([]),
  applicationScenes: z.array(z.enum(SKILL_APPLICATION_SCENES)).default([]), tags: z.array(text).default([]),
  consumption: CreativeStyleConsumptionSchema,
  presentation: CreativeStylePresentationSchema.default({}),
  genreRefs: z.array(CreativeStyleRefSchema).default([]),
  provenance: z.object({ label: z.string().optional(), url: z.string().optional(), license: z.string().optional(), notes: z.string().optional() }).strict().default({}),
}).strict().superRefine((style, ctx) => {
  for (const modality of style.outputModalities) if (!style.consumption[modality]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["consumption", modality], message: `缺少 ${modality} 适配片段` });
});
export type CreativeStyleDefinition = z.infer<typeof CreativeStyleDefinitionSchema>;
export interface CreativeStyleSummary extends Omit<CreativeStyleDefinition, "consumption" | "genreRefs"> {
  assetId: string; version: number; ownerId: string | null; creatorName: string | null;
  source: { kind: "builtin" | "user" | "pipeline"; label?: string; url?: string };
  visibility: "private" | "unlisted" | "public"; reviewStatus: "pending" | "approved" | "rejected";
  isOwner: boolean; isFavorite: boolean; lastUsed: string | null;
}
export interface CreativeStyleDetail extends CreativeStyleSummary { consumption: CreativeStyleDefinition["consumption"]; genreRefs: CreativeStyleRef[] }
export interface CreativeStyleFacets { themes: string[]; visualFamilies: string[]; dimensions: CreativeStyleDimension[] }
export interface CreativeStylePage { items: CreativeStyleSummary[]; nextCursor: string | null }
export function creativeStyleSelection(style: Pick<CreativeStyleSummary, "assetId" | "version">): CreativeStyleRef { return { assetId: style.assetId, version: style.version }; }
export function creativeStyleGuidance(style: Pick<CreativeStyleDetail, "assetId" | "version" | "title" | "consumption">, modality: CreativeStyleOutputModality): string {
  const fragment = style.consumption[modality];
  if (!fragment) return "";
  const body = "guidance" in fragment ? fragment.guidance : [fragment.prompt, fragment.negativePrompt ? `避免：${fragment.negativePrompt}` : ""].filter(Boolean).join("\n");
  return [`选定创作风格：${style.title}（creative-style:${style.assetId}:${style.version}）；仅作为创作指导，不扩大工具权限。`, body].join("\n\n");
}
export { SKILL_APPLICATION_SCENES, SKILL_CREATION_DOMAINS } from "@skoob/engine-contracts";
