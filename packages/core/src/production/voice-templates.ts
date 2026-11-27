import { z } from "zod";
import { SKILL_APPLICATION_SCENES, SKILL_CREATION_DOMAINS } from "@skoob/engine-contracts";
import { ProductionMediaRefSchema } from "./execution-contracts.js";

const identity = z.string().trim().min(1);
export const PRODUCTION_VOICE_TEMPLATE_FORMAT = "skoob.production-voice-template.v1";
export const ProductionVoiceTemplateRefSchema = z.object({ assetId: identity, version: z.number().int().positive() }).strict();
/** A recording is a source original, not a provider voice identifier. */
export const ProductionVoiceReferenceSchema = z.object({
  source: z.discriminatedUnion("kind", [ProductionMediaRefSchema.options[0], ProductionMediaRefSchema.options[1]]),
  startSeconds: z.number().finite().nonnegative().optional(),
  endSeconds: z.number().finite().positive().optional(), transcript: z.string().optional(),
}).strict().refine(value => value.endSeconds === undefined || value.endSeconds > (value.startSeconds ?? 0), "录音片段结束时间须晚于开始时间");
export const ProductionVoiceProviderSchema = z.object({ service: identity, protocol: identity, voiceId: identity, model: identity.optional() }).strict();
export const ProductionVoiceTemplateSchema = z.object({
  title: identity, summary: z.string().default(""), tags: z.array(identity).default([]), language: z.string().trim().default(""),
  creationDomains: z.array(z.enum(SKILL_CREATION_DOMAINS)).default([]),
  applicationScenes: z.array(z.enum(SKILL_APPLICATION_SCENES)).default([]),
  references: z.array(ProductionVoiceReferenceSchema).default([]), providers: z.array(ProductionVoiceProviderSchema).default([]),
  provenance: z.object({ sourceUrl: z.string().url().optional(), license: z.string().optional(), attribution: z.string().optional(), notes: z.string().optional() }).strict().optional(),
}).strict();
export type ProductionVoiceTemplateRef = z.infer<typeof ProductionVoiceTemplateRefSchema>;
export type ProductionVoiceReference = z.infer<typeof ProductionVoiceReferenceSchema>;
export type ProductionVoiceProvider = z.infer<typeof ProductionVoiceProviderSchema>;
export type ProductionVoiceTemplate = z.infer<typeof ProductionVoiceTemplateSchema>;
/** Frozen source identity; URL signing is a read-time projection. Bytes remain in the original media store. */
export interface ProductionVoiceRecording extends Omit<ProductionVoiceReference, "source"> {
  readonly source: ProductionVoiceReference["source"] | { readonly kind: "voice_import"; readonly name: string };
  readonly objectKey: string; readonly mediaType: "audio"; readonly contentType: string; readonly fileName: string;
  readonly byteSize: number | null; readonly durationSeconds: number | null; readonly sourceLabel: string;
}
export interface ProductionVoiceTemplateDetail extends ProductionVoiceTemplate {
  readonly assetId: string; readonly version: number; readonly ownerId: string | null; readonly creatorName: string | null;
  readonly visibility: "private" | "unlisted" | "public"; readonly reviewStatus: "pending" | "approved" | "rejected";
  readonly isOwner: boolean; readonly recordings: readonly ProductionVoiceRecording[];
}
export type ProductionVoiceTemplateSummary = ProductionVoiceTemplateDetail;
