import { z } from "zod";

import type { MemoryProposal } from "../contracts.js";

/** Host-scoped memory protocol; model input never selects a tenant or accepted head. */
export interface NativeMemoryBinding { version: 1; snapshotDigest: string }
export type NativeMemoryOperation =
  | { op: "status" }
  | { op: "prepare"; query: string; phase: "prompt" | "compaction" | "enqueue" }
  | { op: "search"; query: string; offset?: number }
  | { op: "sources"; offset?: number }
  | { op: "read"; revisionId: string; offset?: number; evidenceOffset?: number }
  | { op: "retain"; logicalKey: string; kind: MemoryProposal["kind"];
      content: string; sourceRevisionIds: string[]; memoryRevisionIds: string[]; reason: string };

export interface NativeMemoryPreparation { snapshotDigest: string; context: string }

const uuid = z.string().uuid();
const offset = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const revisionIds = z.array(uuid).max(20);
const retainOperationSchema = z.object({
  op: z.literal("retain"),
  logicalKey: z.string().min(1).max(256),
  kind: z.enum(["fact", "summary", "preference", "note"]),
  content: z.string().min(1).max(12_000),
  sourceRevisionIds: revisionIds,
  memoryRevisionIds: revisionIds,
  reason: z.string().min(1).max(512),
}).strict();

export const nativeMemoryOperationSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("status") }).strict(),
  z.object({ op: z.literal("prepare"), query: z.string().max(200), phase: z.enum(["prompt", "compaction", "enqueue"]) }).strict(),
  z.object({ op: z.literal("search"), query: z.string().max(200), offset: offset.optional() }).strict(),
  z.object({ op: z.literal("sources"), offset: offset.optional() }).strict(),
  z.object({ op: z.literal("read"), revisionId: uuid, offset: offset.optional(), evidenceOffset: offset.optional() }).strict(),
  retainOperationSchema,
]).superRefine((operation, context) => {
  if (operation.op !== "retain") return;
  const all = [...operation.sourceRevisionIds, ...operation.memoryRevisionIds];
  if (!all.length) context.addIssue({ code: z.ZodIssueCode.custom, path: ["sourceRevisionIds"], message: "At least one granted revision is required" });
  if (all.length > 20) context.addIssue({ code: z.ZodIssueCode.custom, path: ["memoryRevisionIds"], message: "At most 20 unique revisions are allowed" });
  if (new Set(all).size !== all.length) context.addIssue({ code: z.ZodIssueCode.custom, path: ["memoryRevisionIds"], message: "Revision IDs must be unique" });
});

export const nativeRecallArgumentsSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("search"), query: z.string().max(200).optional(), offset: offset.optional() }).strict(),
  z.object({ mode: z.literal("sources"), offset: offset.optional() }).strict(),
  z.object({ mode: z.literal("read"), revisionId: uuid, offset: offset.optional(), evidenceOffset: offset.optional() }).strict(),
]);
export const nativeRetainArgumentsSchema = z.object({
  logicalKey: z.string().min(1).max(256), kind: z.enum(["fact", "summary", "preference", "note"]),
  content: z.string().min(1).max(12_000), sourceRevisionIds: revisionIds, memoryRevisionIds: revisionIds,
  reason: z.string().min(1).max(512),
}).strict().superRefine((input, context) => {
  const all = [...input.sourceRevisionIds, ...input.memoryRevisionIds];
  if (!all.length) context.addIssue({ code: z.ZodIssueCode.custom, path: ["sourceRevisionIds"], message: "At least one granted revision is required" });
  if (all.length > 20) context.addIssue({ code: z.ZodIssueCode.custom, path: ["memoryRevisionIds"], message: "At most 20 unique revisions are allowed" });
  if (new Set(all).size !== all.length) context.addIssue({ code: z.ZodIssueCode.custom, path: ["memoryRevisionIds"], message: "Revision IDs must be unique" });
});
export const nativeReflectArgumentsSchema = z.object({
  query: z.string().min(1).max(200), logicalKey: z.string().min(1).max(256),
}).strict();

const proposal = {
  type: "object", additionalProperties: false,
  properties: {
    logicalKey: { type: "string", minLength: 1, maxLength: 256 },
    kind: { type: "string", enum: ["fact", "summary", "preference", "note"] },
    content: { type: "string", minLength: 1, maxLength: 12000 },
    sourceRevisionIds: { type: "array", maxItems: 20, items: { type: "string", format: "uuid" } },
    memoryRevisionIds: { type: "array", maxItems: 20, items: { type: "string", format: "uuid" } },
    reason: { type: "string", minLength: 1, maxLength: 512 },
  }, required: ["logicalKey", "kind", "content", "sourceRevisionIds", "memoryRevisionIds", "reason"],
};

/** Shared discovery schema for the host grant and native tool factory. */
export const NATIVE_MEMORY_TOOLS = [
  { name: "recall", description: "读取本书授权记忆。mode=search 查询已采纳记忆短目录；mode=read 按 revisionId 分页展开；mode=sources 列出可引用的原文版本。候选不会当作已确认事实返回。",
    parameters: { type: "object", additionalProperties: false, properties: {
      mode: { type: "string", enum: ["search", "read", "sources"] }, query: { type: "string", maxLength: 200 },
      revisionId: { type: "string", format: "uuid" }, offset: { type: "integer", minimum: 0 }, evidenceOffset: { type: "integer", minimum: 0 },
    }, required: ["mode"] } },
  { name: "retain", description: "提交带授权依据的记忆。普通 summary/note 在依据有效时会自动发布；fact/preference 仍保留为候选。不能修改正文或已确认事实。", parameters: proposal },
  { name: "memory_edit", description: "针对同一 logicalKey 提出修订候选，保留旧版本与依据；不会原位修改或自动覆盖已确认记忆。", parameters: proposal },
  { name: "reflect", description: "使用当前选定模型整理授权召回目录，形成带依据的 summary；使用同一请求预算，不额外调用验证模型。有效的派生 summary 会自动发布，详细事实仍需核对来源。",
    parameters: { type: "object", additionalProperties: false, properties: {
      query: { type: "string", minLength: 1, maxLength: 200 },
      logicalKey: { type: "string", minLength: 1, maxLength: 256 },
    }, required: ["query", "logicalKey"] } },
] as const;
