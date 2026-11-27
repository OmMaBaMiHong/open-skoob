import { z } from "zod";
import { ProductionMediaRefSchema, ProductionExecutionInputSchema, ProductionPresetInvocationSchema } from "./execution-contracts.js";

export const ProductionExecutionDependencyContextSchema = z.object({
  commandId: z.string().trim().min(1), nodeId: z.string().trim().min(1),
  inputs: z.record(z.string(), z.union([ProductionExecutionInputSchema, z.array(ProductionExecutionInputSchema)])),
  dependencies: z.array(z.object({ nodeId: z.string().trim().min(1), kind: z.enum(["production_video", "production_execution"]), clientRequestId: z.string().trim().min(1) }).strict()),
  presetInvocations: z.array(ProductionPresetInvocationSchema).optional(), parameters: z.record(z.string(),z.unknown()).optional(),
  frozenSources: z.record(z.string(),z.unknown()).optional(),
  configurationKey: z.string().optional(),
}).strict();
export type ProductionExecutionDependencyContext = z.infer<typeof ProductionExecutionDependencyContextSchema>;

/** The saved request is independent of the conversation model and of expiring media URLs. */
export const ProductionImageCreateSchema = z.object({
  clientRequestId: z.string().trim().min(1),
  kind: z.enum(["scene", "prop", "shot", "canvas"]),
  prompt: z.string().trim().min(1), size: z.string().trim().min(1).default("1024x1024"),
  service: z.string().trim().min(1).optional(), model: z.string().trim().min(1).optional(),
  episodeId: z.string().trim().min(1).optional(), nodeId: z.string().trim().min(1).optional(),
  shotId: z.string().trim().min(1).optional(), documentRevision: z.number().int().positive().optional(),
  location: z.enum(["cloud", "local"]).default("cloud"),
  reference: ProductionMediaRefSchema.optional(),
  dependencyContext: ProductionExecutionDependencyContextSchema.optional(),
  view: z.string().trim().optional(), purpose: z.string().trim().optional(),
  parameters: z.object({ quality: z.enum(["low", "high"]).optional(),
    aspectRatio: z.literal("3:4").optional(), imageSize: z.enum(["1K", "2K"]).optional() }).strict().optional(),
}).strict();
export type ProductionImageCreateInput = z.infer<typeof ProductionImageCreateSchema>;
export type ProductionExecutionKind = "image" | "audio" | "lipsync" | "comfy" | "render" | "export";
export type ProductionExecutionStatus = "queued" | "submitting" | "pending" | "completed" | "failed" | "uncertain" | "recoverable" | "cancelled";
export interface ProductionExecutionCancelReceipt {
  readonly state: "cancelled" | "pending" | "unsupported" | "unknown";
  readonly message: string; readonly observedAt: string;
}
