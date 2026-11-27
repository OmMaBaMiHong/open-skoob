import { z } from "zod";

const Id = z.string().min(1).max(512);
export const DelegationParentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("subtask"), taskId: Id, attempt: z.number().int().positive(), callId: Id }).strict(),
  z.object({ kind: z.literal("general"), sessionId: Id, runId: Id, stepKey: Id }).strict(),
  z.object({ kind: z.literal("book-chat"), sessionId: Id, messageId: Id, stepKey: Id }).strict(),
  z.object({ kind: z.literal("creation"), workflowId: Id, stepId: Id, attempt: z.number().int().nonnegative() }).strict(),
  z.object({ kind: z.literal("deconstruction"), workflowId: Id, unitKey: Id, attempt: z.number().int().nonnegative() }).strict(),
]);
export const DelegationContextSchema = z.object({
  id: Id, ownerId: Id, bookId: Id.optional(), sourceId: Id.optional(), sourceRevision: Id.optional(),
  chapterRange: z.object({ start: z.number().int().positive(), end: z.number().int().positive() })
    .refine(value => value.end >= value.start).optional(),
  audience: z.discriminatedUnion("kind", [z.object({ kind: z.literal("author") }).strict(),
    z.object({ kind: z.literal("character"), characterId: Id, branchId: Id, storyTime: Id }).strict()]),
  constraints: z.array(z.string()),
  evidence: z.array(z.object({ ref: Id, revision: Id, digest: z.string().regex(/^[a-f0-9]{64}$/), required: z.boolean() }).strict()),
  allowedToolNames: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/)).max(64),
}).strict();
export const DelegatedTaskSpecSchema = z.object({
  taskId: Id, parent: DelegationParentSchema, context: DelegationContextSchema,
  purpose: z.enum(["research", "review-evidence", "analysis-completion"]),
  instruction: z.string().min(1), systemPrompt: z.string().min(1), modelBindingId: Id,
  inputDigest: z.string().regex(/^[a-f0-9]{64}$/), outputContract: Id, budgetRef: Id,
}).strict();
export type DelegationParent = z.infer<typeof DelegationParentSchema>;
export type ContextManifest = z.infer<typeof DelegationContextSchema>;
export type DelegatedTaskSpec = z.infer<typeof DelegatedTaskSpecSchema>;
export type DelegatedTaskStatus = "queued" | "running" | "completed" | "partial" | "needs_input" | "failed" | "cancelled" | "uncertain";
export interface DelegatedUsage {
  input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number;
}
/** Result is private task data. Public progress is emitted separately, without raw tools or reasoning. */
export interface DelegatedTaskResult {
  status: Exclude<DelegatedTaskStatus, "queued" | "running">;
  finishReason: string; value: unknown; usage: DelegatedUsage[];
  nativeSessionRef?: string; error?: string;
}
export const DelegatedTaskResultSchema = z.object({
  status: z.enum(["completed", "partial", "needs_input", "failed", "cancelled", "uncertain"]),
  finishReason: z.string().min(1), value: z.unknown(),
  usage: z.array(z.object({ input: z.number().finite().nonnegative(), output: z.number().finite().nonnegative(),
    cacheRead: z.number().finite().nonnegative(), cacheWrite: z.number().finite().nonnegative(), totalTokens: z.number().finite().nonnegative() })),
  nativeSessionRef: z.string().optional(), error: z.string().optional(),
});
export interface DelegatedTaskReceipt {
  taskId: string; inputDigest: string; manifestId: string;
  executionEpoch: number; continuationRef?: string;
  status: DelegatedTaskResult["status"]; resultRef: string; evidenceRefs: string[];
  missing: string[]; nativeSessionRef?: string; usageRef: string; finishReason: string;
}
export interface DelegationPort {
  start(spec: DelegatedTaskSpec): Promise<{ taskId: string }>;
  startResume(spec: DelegatedTaskSpec, checkpointRef: string): Promise<{ taskId: string; executionEpoch: number; continuationRef?: string }>;
  /** Explicit original-parent reauthorization; observing/replaying a task never resumes it. */
  resume(spec: DelegatedTaskSpec, checkpointRef: string, signal: AbortSignal): Promise<DelegatedTaskReceipt>;
  observe(taskId: string): Promise<DelegatedTaskReceipt | null>;
  run(spec: DelegatedTaskSpec, signal: AbortSignal): Promise<DelegatedTaskReceipt>;
  cancel(taskId: string, reason: string): Promise<void>;
}
