import { z } from "zod";

// Created by the trusted host. This is not a model-supplied identity or an ACL grant.
export const MemoryScopeSchema = z.object({
  ownerId: z.string().min(1), domain: z.enum(["book", "user", "task", "world"]),
  domainId: z.string().min(1), branchKey: z.string().min(1),
}).strict();
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
export const MemoryAuditSchema = z.object({
  actorId: z.string().min(1), reason: z.string().min(1), policyVersion: z.string().min(1), taskId: z.string().min(1).optional(),
}).strict();
export type MemoryAudit = z.infer<typeof MemoryAuditSchema>;
export const SourceEvidenceSchema = z.object({
  type: z.literal("source"), sourceRef: z.string().min(1), revisionId: z.string().uuid(), contentHash: hash,
}).strict();
export const EvidenceSchema = z.discriminatedUnion("type", [
  SourceEvidenceSchema,
  z.object({ type: z.literal("memory"), logicalKey: z.string().min(1), revisionId: z.string().uuid() }).strict(),
]);
export type MemoryEvidence = z.infer<typeof EvidenceSchema>;
export type SourceEvidence = z.infer<typeof SourceEvidenceSchema>;
export const SourceWriteSchema = z.object({
  commandKey: z.string().min(1), sourceRef: z.string().min(1), contentHash: hash.nullable(), contentRef: z.string().min(1).nullable(),
  audit: MemoryAuditSchema.optional(),
}).strict().refine(v => (v.contentHash === null) === (v.contentRef === null), "A deletion clears both hash and content reference");
export type SourceWrite = z.infer<typeof SourceWriteSchema>;
export interface MemorySource {
  sourceRef: string; revisionId: string; contentHash: string | null; contentRef: string | null; deleted: boolean;
}
export const MemoryProposalSchema = z.object({
  commandKey: z.string().min(1), logicalKey: z.string().min(1), kind: z.enum(["fact", "summary", "preference", "note"]),
  content: z.string().min(1), expectedRevision: z.string().uuid().nullable(), evidence: z.array(EvidenceSchema).min(1),
  audit: MemoryAuditSchema,
}).strict();
export type MemoryProposal = z.infer<typeof MemoryProposalSchema>;
export interface MemoryCandidate { revisionId: string; logicalKey: string; status: "proposed" }
export interface MemoryDecision { revisionId: string; logicalKey: string; status: "accepted" | "conflict" | "stale" }
export const MemoryAcceptanceSchema = z.object({
  commandKey: z.string().min(1), revisionId: z.string().uuid(), audit: MemoryAuditSchema,
}).strict();
export type MemoryAcceptance = z.infer<typeof MemoryAcceptanceSchema>;
export interface AcceptedMemory {
  revisionId: string; logicalKey: string; kind: MemoryProposal["kind"]; content: string;
  contentHash: string; evidence: MemoryEvidence[];
}
export interface MemorySnapshot {
  scope: MemoryScope; digest: string; memories: AcceptedMemory[]; staleKeys: string[]; missingKeys: string[];
}
export const MemoryReadEntrySchema = z.object({
  logicalKey: z.string().min(1), revisionId: z.string().uuid(), contentHash: hash,
}).strict();
export const MemoryReadSnapshotSchema = z.object({
  schemaVersion: z.literal(1), scope: MemoryScopeSchema, sources: z.array(SourceEvidenceSchema),
  entries: z.array(MemoryReadEntrySchema), digest: hash,
}).strict().superRefine((snapshot, context) => {
  if (snapshot.sources.some((source, index) => index > 0 && snapshot.sources[index - 1]!.sourceRef >= source.sourceRef)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["sources"], message: "Sources must be unique and sorted by sourceRef" });
  }
  if (snapshot.entries.some((entry, index) => index > 0 && snapshot.entries[index - 1]!.logicalKey >= entry.logicalKey)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["entries"], message: "Entries must be unique and sorted by logicalKey" });
  }
  if (snapshot.sources.length === 0 && snapshot.entries.length > 0) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["entries"], message: "An empty source grant cannot freeze entries" });
  }
});
/** Trusted-host read descriptor; its digest checks integrity and is not an ACL token. */
export type MemoryReadSnapshot = z.infer<typeof MemoryReadSnapshotSchema>;
export type MemoryReadEvidence = MemoryEvidence & { referenceTruncated?: true };
export interface MemoryReadItem {
  /** Optional freshness signal; age never makes knowledge unreadable. */
  createdAt?: string;
  logicalKey: string; logicalKeyTruncated?: true; revisionId: string; kind: MemoryProposal["kind"];
  brief: string; contentHash: string; evidence: MemoryReadEvidence[]; evidenceCount: number; evidenceNextOffset: number | null;
}
export interface MemoryReadSearchResult {
  snapshotDigest: string; items: MemoryReadItem[]; nextOffset: number | null;
}
export interface MemoryReadDetail {
  snapshotDigest: string; logicalKey: string; logicalKeyTruncated?: true; revisionId: string; kind: MemoryProposal["kind"];
  contentHash: string; evidence: MemoryReadEvidence[]; evidenceCount: number; evidenceOffset: number; evidenceNextOffset: number | null;
  content: string; offset: number; nextOffset: number | null; totalChars: number;
}
export interface MemoryJobLease {
  id: string; scope: MemoryScope; worker: string; epoch: number;
  kind: "source_changed" | "memory_accepted" | "scope_purged"; targetKey: string; revisionId: string;
}

export interface MemoryIndexChunk {
  id: string;
  title: string;
  text: string;
  chunkIndex: number;
}

export interface MemoryIndexProjection {
  collectionKey: string;
  revisionId: string;
  contentHash: string;
  compilerVersion: string;
  digest: string;
  chunks: MemoryIndexChunk[];
}

/** PG-frozen work handed to the external indexer; the store verifies it again on finish. */
export interface MemoryIndexJobWork {
  collectionKey: string;
  current: boolean;
  invalidateRevisionIds: string[];
  projection?: MemoryIndexProjection;
}

export interface MemoryIndexJobReceipt {
  projection?: { digest: string; chunkIds: string[] };
  invalidatedRevisionIds: string[];
  purged: boolean;
}

export interface MemoryReadProjections {
  collectionKey: string;
  projections: Array<{ revisionId: string; digest: string; chunkIds: string[] }>;
}
