import { z } from "zod";
import { SoulSubjectRefSchema, type SoulSubjectRef } from "./soul.js";

/** C01 exposes original profile references and scoped working notes, not another character profile. */
export const SOUL_BLOCK_DEFINITIONS = [
  { id: "identity", label: "原身份与手写锚点", storage: "original-profile", editable: false, selfEditable: false,
    description: "实时引用原主体的身份、persona与bio；本块不写人物档案，用户仍在原档案编辑这些字段。" },
  { id: "working-notes", label: "私人工作备注与方法补充", storage: "memory-note", editable: true, selfEditable: true,
    description: "当前账号为原主体保存的工作备注和方法候选；允许清空，不代替原身份、用户偏好或已确认剧情。" },
] as const;
export const SoulBlockIdSchema = z.enum(["identity", "working-notes"]);
export type SoulBlockId = z.infer<typeof SoulBlockIdSchema>;

/** The original resource reference is resolved by its Host; owner and memory scope are never request fields. */
export const SoulMemoryContextRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("book"), bookId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("work-team-task"), taskId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("general-run"), runId: z.string().min(1) }).strict(),
]);
export type SoulMemoryContextRef = z.infer<typeof SoulMemoryContextRefSchema>;

/** Original structured selections only; this derives no owner, memory scope or story branch. */
export function soulMemoryContextForInput(input: {
  workTeam?: { taskId: string };
  binding?: { kind: string; id: string } | null;
  theater?: { bookId: string };
}): SoulMemoryContextRef | undefined {
  return input.workTeam ? { kind: "work-team-task", taskId: input.workTeam.taskId }
    : input.binding?.kind === "book" ? { kind: "book", bookId: input.binding.id }
      : input.theater ? { kind: "book", bookId: input.theater.bookId } : undefined;
}

/** Structurally the existing MemoryScope, without a dependency from contracts back to the memory package. */
export interface SoulBlockScope { ownerId: string; domain: "user" | "book" | "task" | "world"; domainId: string; branchKey: string }
/** Trusted Host-only binding for an accepted task; never a network/model input or an access grant. */
export type SoulMemoryContextBinding = {
  contextRef?: SoulMemoryContextRef; blockScope?: SoulBlockScope; experienceScope?: SoulBlockScope;
};
export interface SoulBlockEvidence {
  type: "source"; sourceRef: string; revisionId: string; contentHash: string;
}
export interface SoulBlockOrigin {
  kind: "user-edit" | "agent-edit" | "rollback";
  actorId: string; reason: string; taskId?: string;
  basedOnRevision: string | null;
  restoredFromRevision?: string;
}
export interface SoulBlock {
  id: SoulBlockId; label: string; description: string;
  storage: "original-profile" | "memory-note";
  editable: boolean; selfEditable: boolean;
  subject: SoulSubjectRef; scope: SoulBlockScope;
  content: string | null; revisionId: string | null;
  status: "ready" | "empty" | "source_unavailable";
  source: { kind: "original-profile"; reference: string; revisionId?: string; digest: string }
    | { kind: "memory-note"; logicalKey: string; evidence: SoulBlockEvidence[] };
  origin?: SoulBlockOrigin;
}
export interface SoulBlocksView {
  subject: SoulSubjectRef; name: string; scope: SoulBlockScope;
  identityRevision: string; blocks: SoulBlock[];
}
export interface SoulBlockRevision {
  revisionId: string; content: string; createdAt: string;
  origin: SoulBlockOrigin; source: SoulBlockEvidence;
  sourceStatus: "available" | "unavailable";
}
export interface SoulBlockHistory {
  subject: SoulSubjectRef; scope: SoulBlockScope; blockId: SoulBlockId;
  currentRevision: string | null; revisions: SoulBlockRevision[];
}
export interface SoulBlockSourceView {
  subject: SoulSubjectRef; blockId: SoulBlockId; revisionId: string;
  source: SoulBlockEvidence; status: "available" | "unavailable";
  content?: { subject: SoulSubjectRef; blockId: SoulBlockId; content: string; origin: SoulBlockOrigin };
}

// Empty and multiline text are intentional. Capacity is governed by the existing storage contract.
export const SoulBlockWriteSchema = z.object({
  content: z.string(), expectedRevision: z.string().uuid().nullable(), reason: z.string().optional(),
}).strict();
export type SoulBlockWrite = z.infer<typeof SoulBlockWriteSchema>;
export const SoulBlockRollbackSchema = z.object({
  revisionId: z.string().uuid(), expectedRevision: z.string().uuid().nullable(), reason: z.string().optional(),
}).strict();
export type SoulBlockRollback = z.infer<typeof SoulBlockRollbackSchema>;
export const SoulBlocksReadSchema = z.object({ subject: SoulSubjectRefSchema, contextRef: SoulMemoryContextRefSchema.optional() }).strict();

/** Host-provided actor facts; never fields copied from a model-controlled scope or request body. */
export interface SoulBlockWriteActor { actor?: "user" | "agent"; taskId?: string; commandKey?: string }
export interface SoulAssembleContextOptions {
  query?: string; taskId?: string; usage?: string; includeLongTermMemory?: boolean;
  contextRef?: SoulMemoryContextRef;
  /** An existing task checkpoint, not an API input or an access grant. */
  frozen?: SoulContextAssembly;
}
/** Immutable task input. Keeping this object on the original run freezes blocks and recalled versions. */
export interface SoulContextAssembly {
  subject: SoulSubjectRef; name: string; scope: SoulBlockScope;
  /** Original access reference and requester are distinct from a shared book memory's owner. */
  contextRef?: SoulMemoryContextRef; requesterId?: string;
  /** Reports may retain an existing book/user scope while task working notes use the task scope. */
  experienceScope?: SoulBlockScope;
  /** Existing user/main methods are a separate read layer, never copied into a book/task block. */
  personalBlockScope?: SoulBlockScope; personalBlockRevisions?: Record<string, string | null>;
  stableText: string; variableText: string; text: string;
  /** Present only for a dream originally assembled from this authorized scope. */
  dreamScope?: SoulBlockScope;
  /** Host-rendered suffix, tracked separately so refreshed past-life views never accumulate on recovery. */
  pastLifeText?: string;
  /** Private memory can be disabled on a later turn without replaying notes from stableText. Older checkpoints may lack this. */
  identityOnlyText?: string;
  identityRevision: string; blockRevisions: Record<string, string | null>;
  experienceRevisions: string[]; skillAssetIds: string[]; skillVersions: Record<string, number>;
  memoryRevision?: string; warnings: string[];
  /** Existing enabled Bot strategy, frozen by the original member task without changing activation or loading methods. */
  sequence?: { id: string; version: number; stage: 1 | 2 | 3 | 4 | null; growthStrategy: string; memoryRevision: string };
}

/** Named provenance of the frozen assembly: references and versions only, never copied source text or credentials. */
export function soulProvenance(assembly: SoulContextAssembly): string | undefined {
  const reference = assembly.contextRef
    ? assembly.contextRef.kind === "book" ? `book/${assembly.contextRef.bookId}`
      : assembly.contextRef.kind === "work-team-task" ? `task/${assembly.contextRef.taskId}`
        : `run/${assembly.contextRef.runId}`
    : undefined;
  const parts = [
    assembly.scope ? `scope=${assembly.scope.domain}/${assembly.scope.domainId}@${assembly.scope.branchKey}` : undefined,
    reference ? `引用=${reference}` : undefined,
    assembly.experienceRevisions?.length ? `经历修订=${assembly.experienceRevisions.length}条` : undefined,
    assembly.memoryRevision ? `记忆版本=${assembly.memoryRevision.slice(0, 12)}` : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.length ? `[Skoob soul 来源｜${parts.join(" · ")}]` : undefined;
}

/** Preserve the existing assembly while mapping stable identity and changing facts to native prompt contributions. */
export function soulPromptParts(assembly: SoulContextAssembly): { stableText: string; contextText: string } {
  return { stableText: assembly.stableText,
    contextText: [soulProvenance(assembly), assembly.variableText, ...assembly.warnings].filter(Boolean).join("\n\n") };
}
