// 会话持久化唯一契约 = @skoob/core 的 NativeSessionOperation 操作面（治理 P3-4期1 宣告）。
// 本文件的 op schema 是它的权威实现；第二实现（通用 run 的 PG checkpoint）待出现真实
// 消费需求再做适配，不为接口而接口。
import { executeSessionStorageOperation } from "./session-storage.js";
import { z } from "zod";
import type { DelegatedTaskSpec, NativeSessionCheckpoint, NativeSessionOperation, NativeSubtaskBinding, SkoobNativeTool } from "@skoob/core";
import { subtaskDigest, type AgentMemorySessionStore, type AgentSubtaskLease, type SessionExecutionBinding } from "@skoob/core/db";

const path = z.string().min(1).max(512);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const title = z.object({ title: z.string().optional(), source: z.enum(["auto", "user"]).optional(), updatedAt: z.string() }).strict();
export const nativeSessionOperationSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("loadIndex") }).strict(),
  z.object({ op: z.literal("readFull"), path }).strict(),
  z.object({ op: z.literal("readSlices"), path, prefixBytes: integer, suffixBytes: integer }).strict(),
  z.object({ op: z.literal("writeFull"), path, content: z.string(), mtimeMs: integer, title: title.optional(), expectedSize: integer.nullable().optional() }).strict(),
  z.object({ op: z.literal("append"), path, line: z.string(), mtimeMs: integer }).strict(),
  z.object({ op: z.literal("updateSessionTitle"), path, title, mtimeMs: integer }).strict(),
  z.object({ op: z.literal("truncate"), path, mtimeMs: integer }).strict(),
  z.object({ op: z.literal("remove"), paths: z.array(path).min(1).max(2) }).strict(),
  z.object({ op: z.literal("move"), src: path, dst: path, mtimeMs: integer }).strict(),
  z.object({ op: z.literal("checkpoint") }).strict(),
]);

/** Conversation identity is host-owned; changed sources/permissions/model start a separate history. */
export function nativeLogicalSessionKey(spec: DelegatedTaskSpec, tools: SkoobNativeTool[], memoryDigest?: string): string {
  const { id: _manifestId, ...scope } = spec.context;
  const parent = spec.parent.kind === "general" || spec.parent.kind === "book-chat"
    ? [spec.parent.kind, spec.parent.sessionId] : ["task", spec.taskId];
  return subtaskDigest(["native-session-v1", parent, scope, spec.purpose, spec.systemPrompt,
    spec.modelBindingId, spec.outputContract, tools, ...(memoryDigest ? [memoryDigest] : [])]);
}

/** Validate the complete tree before publishing a recoverable snapshot, not merely valid JSON. */
export function validateNativeSession(content: string, lease: AgentSubtaskLease, binding: SessionExecutionBinding, modelId: string, subtaskBinding?: NativeSubtaskBinding, authorizedTask = lease.spec.instruction) {
  if (!content.endsWith("\n")) throw new Error("SESSION_INCOMPLETE_TAIL");
  const entries = content.split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as Record<string, unknown>);
  if (entries[0]?.type === "title") entries.shift();
  const header = entries.shift();
  if (header?.type !== "session" || typeof header.id !== "string" || !header.id) throw new Error("SESSION_HEADER_INVALID");
  const seen = new Set<string>();
  let leafId: string | null = null;
  let init: Record<string, unknown> | undefined;
  let packet: Record<string, unknown> | undefined;
  for (const entry of entries) {
    if (typeof entry.id !== "string" || !entry.id || seen.has(entry.id)
      || !(entry.parentId === null || typeof entry.parentId === "string" && seen.has(entry.parentId))) {
      throw new Error("SESSION_TREE_INVALID");
    }
    if (entry.type === "compaction" && (typeof entry.firstKeptEntryId !== "string" || !seen.has(entry.firstKeptEntryId))) {
      throw new Error("SESSION_COMPACTION_INVALID");
    }
    seen.add(entry.id); leafId = entry.id;
    if (entry.type === "session_init") init = entry;
    if (entry.type === "custom" && entry.customType === "skoob_context_packet") packet = entry.data as Record<string, unknown>;
  }
  if (!init || init.task !== authorizedTask || !Array.isArray(init.tools)
    || init.tools.some(tool => tool !== "yield" && !(subtaskBinding && ["task", "wait"].includes(String(tool)))
      && !lease.spec.context.allowedToolNames.includes(String(tool)))) {
    throw new Error("SESSION_INIT_MISMATCH");
  }
  if (!packet || packet.bindingId !== binding.id || packet.taskId !== lease.id || packet.attempt !== lease.attempt
    || packet.packetDigest !== lease.contextPacket?.packetDigest || packet.inputDigest !== lease.spec.inputDigest
    || packet.modelBindingId !== lease.spec.modelBindingId) throw new Error("SESSION_CONTEXT_MISMATCH");
  return { leafId, nativeSessionId: header.id };
}

export interface NativeSessionHost {
  invoke(operation: NativeSessionOperation): Promise<unknown>;
  validateReference(reference: string): Promise<void>;
  close(): Promise<void>;
}

/** Node/PG storage stays inside the existing lease-fenced host transaction. */
export async function createNativeSessionHost(options: {
  store: AgentMemorySessionStore; lease: AgentSubtaskLease; binding: SessionExecutionBinding; directory: string;
  modelId: string;
  subtaskBinding?: NativeSubtaskBinding;
  /** Exact wake message already committed in this lease epoch's host authorization event. */
  authorizedTask?: string;
}): Promise<NativeSessionHost> {
  const { store, lease, binding } = options;
  let closed = false;
  let failure: Error | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let checkpoint: NativeSessionCheckpoint | undefined;

  return {
    invoke(raw) {
      const operation = nativeSessionOperationSchema.parse(raw);
      const paths = "path" in operation ? [operation.path] : operation.op === "remove" ? operation.paths
        : operation.op === "move" ? [operation.src, operation.dst] : [];
      if (paths.some(value => !binding.allowedPaths.includes(value))) return Promise.reject(new Error("SESSION_PATH_FORBIDDEN"));
      const action = tail.then(async () => {
        if (closed || failure) throw failure ?? new Error("SESSION_HOST_CLOSED");
        if (checkpoint) {
          if (operation.op === "checkpoint") return checkpoint;
          throw new Error("SESSION_ALREADY_CHECKPOINTED");
        }
        if (operation.op === "checkpoint") {
          checkpoint = await store.checkpoint(lease, binding, content => validateNativeSession(content, lease, binding, options.modelId, options.subtaskBinding, options.authorizedTask));
          return checkpoint;
        }
        return store.withStorage(lease, binding, db => executeSessionStorageOperation(db, operation));
      }).catch(error => {
        if (["writeFull", "append", "updateSessionTitle", "truncate", "remove", "move"].includes(operation.op)) {
          failure = new Error("SESSION_STORAGE_WRITE_FAILED");
        }
        throw error;
      });
      tail = action.catch(() => undefined);
      return action;
    },
    async validateReference(reference) {
      if (!checkpoint || reference !== checkpoint.reference) throw new Error("SESSION_CHECKPOINT_REFERENCE_MISMATCH");
      await store.readCheckpoint(lease.ownerId, reference);
    },
    async close() {
      await tail;
      closed = true;
    },
  };
}
