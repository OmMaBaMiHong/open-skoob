import { z } from "zod";
import { ProductionCreateSourceSchema } from "./source-contracts.js";

const identity = z.string().trim().min(1);
const positiveId = z.number().int().positive();
export const ProductionExecutionModalitySchema = z.enum(["text", "image", "audio", "video", "any"]);
export type ProductionExecutionModality = z.infer<typeof ProductionExecutionModalitySchema>;

/** Durable identity only. Readers resolve permissions and signed resource URLs at execution time. */
export const ProductionMediaRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("agent_media"), agentUid: identity, mediaId: positiveId }).strict(),
  z.object({ kind: z.literal("production_media"), projectId: identity, mediaId: positiveId }).strict(),
]);
export type ProductionMediaRef = z.infer<typeof ProductionMediaRefSchema>;
/** Full source identity, including the owning Agent/project or pinned asset version. */
export function productionMediaRefKey(ref: ProductionMediaRef): string {
  if (ref.kind === "agent_media") return JSON.stringify([ref.kind, ref.agentUid, ref.mediaId]);
  return JSON.stringify([ref.kind, ref.projectId, ref.mediaId]);
}
export const ProductionExecutionTaskRefSchema = z.object({
  kind: z.enum(["production_video", "production_execution"]), id: identity,
}).strict();
export type ProductionExecutionTaskRef = z.infer<typeof ProductionExecutionTaskRefSchema>;

export const ProductionExecutionInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("source"), source: ProductionCreateSourceSchema, label: identity.optional() }).strict(),
  z.object({ kind: z.literal("literal"), value: z.union([z.string(), z.number().finite(), z.boolean(), z.null()]) }).strict(),
  z.object({ kind: z.literal("media"), ref: ProductionMediaRefSchema, modality: ProductionExecutionModalitySchema.optional(),
    role: identity.optional(), label: identity.optional() }).strict(),
  z.object({ kind: z.literal("node_output"), nodeId: identity, portId: identity }).strict(),
  /** Portable template input, intentionally unresolved until the work instance chooses its own media. */
  z.object({ kind: z.literal("slot"), slotId: identity, modality: ProductionExecutionModalitySchema.optional(), role: identity.optional(),sourceSlotId:identity.optional() }).strict(),
]);
export type ProductionExecutionInput = z.infer<typeof ProductionExecutionInputSchema>;
export const ProductionExecutionPortSchema = z.object({
  id: identity, modality: ProductionExecutionModalitySchema,
  required: z.boolean().optional(), multiple: z.boolean().optional(), role: identity.optional(),
}).strict();
export type ProductionExecutionPort = z.infer<typeof ProductionExecutionPortSchema>;
export const ProductionExecutionTargetSchema = z.object({
  location: z.enum(["cloud", "local"]), service: identity.optional(), model: identity.optional(),
  machineId: identity.optional(),
}).strict();
export type ProductionExecutionTarget = z.infer<typeof ProductionExecutionTargetSchema>;

export const ProductionPresetInvocationSchema = z.object({
  preset: z.object({ assetId: identity, version: positiveId }).strict(),
  inputValues: z.record(z.string(), ProductionExecutionInputSchema).default({}),
  parameters: z.record(z.string(), z.unknown()).default({}),
  /** Runtime copy paths, never a mutation of the selected published workflow. */
  workflowMapping: z.array(z.object({
    source: z.enum(["input", "parameter"]), key: identity, path: z.array(z.union([z.string(), z.number().int().nonnegative()])),
  }).strict()).optional(),
}).strict();
export type ProductionPresetInvocation = z.infer<typeof ProductionPresetInvocationSchema>;
