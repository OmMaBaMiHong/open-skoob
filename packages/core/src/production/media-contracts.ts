import { z } from "zod";
import { ProductionExecutionTaskRefSchema, ProductionMediaRefSchema } from "./execution-contracts.js";
import { ProductionVoiceTemplateRefSchema } from "./voice-templates.js";

const ProductionStoryboardDialogueSchema = z.object({
  id: z.string().trim().min(1), speakerUid: z.string().trim().min(1), text: z.string(), delivery: z.enum(["on_screen", "voice_over", "off_screen", "internal"]),
}).strict();
const LegacyProductionVideoReferenceSchema = z.union([
  z.object({ agentUid: z.string().trim().min(1), mediaId: z.number().int().positive() }).strict(),
  z.object({ projectMediaId: z.number().int().positive() }).strict(),
]);
const ProductionVideoReferenceSchema = z.union([LegacyProductionVideoReferenceSchema, ProductionMediaRefSchema]);
const ProductionAudioAlignmentSchema = z.object({
  text: z.string(), startSeconds: z.number().finite().nonnegative(), endSeconds: z.number().finite().nonnegative(),
}).strict().refine(value => value.endSeconds >= value.startSeconds, "声音对齐结束时间不能早于开始时间");

export const PRODUCTION_MEDIA_KINDS = ["scene", "prop", "shot", "canvas", "dialogue", "composition"] as const;
export const ProductionMediaKindSchema = z.enum(PRODUCTION_MEDIA_KINDS);
export type ProductionMediaKind = z.infer<typeof ProductionMediaKindSchema>;
export const PRODUCTION_MEDIA_KIND_LABELS: Readonly<Record<ProductionMediaKind, string>> = {
  scene: "场景", prop: "道具", shot: "镜头", canvas: "画布素材", dialogue: "对白音频", composition: "成片",
};
export function isProductionMediaKind(value: unknown): value is ProductionMediaKind {
  return ProductionMediaKindSchema.safeParse(value).success;
}
const time = z.number().finite().nonnegative();
export const ProductionMediaTimeRangeSchema = z.object({ startSeconds: time, endSeconds: time }).strict()
  .refine(range => range.endSeconds >= range.startSeconds, "结束时间不能早于开始时间");
const identity = z.string().trim().min(1);
export const ProductionNativeVideoReceiptSchema = z.object({
  status: z.literal("completed"), promptId: z.string().uuid(), inputHash: z.string().regex(/^[a-f0-9]{64}$/u),
  width: z.number().int().positive(), height: z.number().int().positive(), frames: z.number().int().positive(),
  durationSeconds: z.number().finite().positive(), elapsedSeconds: time,
  generationMode: z.enum(["text", "reference"]).optional(), checkpoint: identity.optional(),
  previousSourceMediaId: z.number().int().positive().optional(), previousSourceEndSeconds: time.optional(),
  firstFrameMediaId: z.number().int().positive().optional(),
  endFrameMediaId: z.number().int().positive().optional(),
  continuityCastUids: z.array(identity).optional(),
  guidedDialogueIds: z.array(identity).optional(),
});
/** Public execution provenance and measured original-file facts. No credentials,
 * signed resource URLs or machine-local paths belong to the media projection. */
export const ProductionMediaMetadataSchema = z.object({
  size: z.string().optional(), durationSeconds: z.number().finite().positive().optional(),
  width: z.number().int().positive().optional(), height: z.number().int().positive().optional(),
  codec: z.string().optional(), pixelFormat: z.string().optional(),
  references: z.array(ProductionVideoReferenceSchema).optional(), dialogues: z.array(ProductionStoryboardDialogueSchema).optional(),
  audioStreamCount: z.number().int().nonnegative().optional(), subtitleStreamCount: z.number().int().nonnegative().optional(),
  sampleRate: z.number().int().positive().optional(), channels: z.number().int().positive().optional(),
  voiceId: identity.optional(), voiceService: identity.optional(), voiceMediaId: z.number().int().positive().optional(),
  voiceTemplateRef: ProductionVoiceTemplateRefSchema.optional(),
  alignment: z.array(ProductionAudioAlignmentSchema).optional(),
  videoTaskId: z.string().optional(), episodeId: z.string().optional(), shotId: z.string().optional(),
  providerRequestId: z.string().optional(), model: z.string().optional(), protocol: z.string().optional(),
  nativeReceipt: ProductionNativeVideoReceiptSchema.optional(),
  inspectionWarning: identity.optional(),
  executionTaskRef: ProductionExecutionTaskRefSchema.optional(), nodeId: identity.optional(),
  documentRevision: z.number().int().positive().optional(), timelineRevision: z.number().int().positive().optional(),
  shotIds: z.array(identity).optional(), dialogueId: identity.optional(), speakerAgentUid: identity.optional(),
  textRevision: z.number().int().positive().optional(), timeRange: ProductionMediaTimeRangeSchema.optional(),
  dialogueTimings: z.array(z.object({ dialogueId: identity, speakerAgentUid: identity.optional(),
    range: ProductionMediaTimeRangeSchema }).strict()).optional(),
  inputRefs: z.array(ProductionMediaRefSchema).optional(), derivedFrom: z.array(ProductionMediaRefSchema).optional(),
});
export type ProductionMediaMetadata = z.infer<typeof ProductionMediaMetadataSchema>;

/** Keep each valid declared field independently, as the historical metadata
 * whitelist did. Invalid optional facts cannot erase an otherwise valid receipt. */
export function normalizeProductionMediaMetadata(value: unknown): ProductionMediaMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(ProductionMediaMetadataSchema.shape)) {
    const parsed = schema.safeParse((value as Record<string, unknown>)[key]);
    if (parsed.success && parsed.data !== undefined) result[key] = parsed.data;
  }
  return result as ProductionMediaMetadata;
}
