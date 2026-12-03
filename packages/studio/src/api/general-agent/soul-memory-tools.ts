import { createHash } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import { z } from "zod";
import { generalTextResult, type GeneralCapability } from "@skoob/core";
import type { GeneralRunLease } from "@skoob/core/db";
import type { SoulMemoryContextRef, SoulSubjectRef } from "@skoob/engine-contracts";
import type { PiSoulRuntime } from "./pi-soul.js";

const WriteNoteArgs = z.object({
  content: z.string().max(8000),
  expectedRevision: z.string().uuid().nullable(),
  reason: z.string().trim().min(1).max(200),
  scope: z.enum(["current", "personal"]).optional(),
}).strict();

/**
 * Self-memory and craft-evolution tools for active Bot subjects (Soul Bots,
 * production/screenplay expert Bots, and the production director Bot).
 * Respects scoped contextRef (book/task) by default so book-specific notes never leak
 * into global user/main, while allowing explicit `scope: "personal"` for cross-project craft notes.
 */
export function createSoulBotMemoryTools(
  soul: PiSoulRuntime,
  lease: GeneralRunLease,
  subject: SoulSubjectRef,
  assertActive: () => Promise<unknown>,
  contextRef?: SoulMemoryContextRef,
): { capabilities: GeneralCapability[]; instruction: string } {
  const resolveContext = (rawScope?: unknown) =>
    rawScope === "personal" ? undefined : contextRef;
  const scopeSchema = Type.Optional(Type.Union([Type.Literal("current"), Type.Literal("personal")]));
  const capabilities: GeneralCapability[] = [
    {
      available: true,
      effect: "read",
      replaySafe: true,
      concurrency: "shared",
      tool: {
        name: "search_soul_memory",
        label: "检索 Bot 经验记忆",
        description: "检索本专业 Bot 在过往章节的写作经历、审稿反馈与已验证方法（按当前 Bot 身份与作用域隔离）。开工前或遇到同类大纲、人物、章节衔接或伏笔问题时查询；query 留空可看近期经验。",
        parameters: contextRef
          ? Type.Object({ query: Type.Optional(Type.String({ maxLength: 200 })), scope: scopeSchema }, { additionalProperties: false })
          : Type.Object({ query: Type.Optional(Type.String({ maxLength: 200 })) }, { additionalProperties: false }),
        execute: async (_callId, raw, signal) => {
          signal?.throwIfAborted();
          await assertActive();
          const parsed = (raw ?? {}) as { query?: unknown; scope?: unknown };
          const query = typeof parsed.query === "string" ? parsed.query.trim() : "";
          const activeContext = resolveContext(parsed.scope);
          const recalled = activeContext
            ? await soul.engine.recallSubject(lease.ownerId, subject, query, activeContext)
            : await soul.engine.recallSubject(lease.ownerId, subject, query);
          return generalTextResult({
            subject,
            ...(activeContext ? { contextRef: activeContext } : {}),
            query,
            recall: recalled.recall,
            revisionIds: recalled.revisionIds,
            snapshotDigest: recalled.snapshotDigest,
          });
        },
      },
    },
    {
      available: true,
      effect: "read",
      replaySafe: true,
      concurrency: "shared",
      tool: {
        name: "read_soul_notes",
        label: "读取 Bot 工作笔记",
        description: "读取本专业 Bot 持久保存的工作笔记与方法补充（working-notes）及当前 revisionId。写入新笔记前先读取以获取 expectedRevision。",
        parameters: contextRef
          ? Type.Object({ scope: scopeSchema }, { additionalProperties: false })
          : Type.Object({}, { additionalProperties: false }),
        execute: async (_callId, raw, signal) => {
          signal?.throwIfAborted();
          await assertActive();
          const activeContext = resolveContext((raw as { scope?: unknown } | undefined)?.scope);
          const view = activeContext
            ? await soul.engine.readBlocks(lease.ownerId, subject, activeContext)
            : await soul.engine.readBlocks(lease.ownerId, subject);
          const working = view.blocks.find(block => block.id === "working-notes");
          return generalTextResult({
            subject,
            ...(activeContext ? { contextRef: activeContext } : {}),
            name: view.name,
            blockId: "working-notes",
            status: working?.status ?? "empty",
            revisionId: working?.revisionId ?? null,
            content: working?.content ?? "",
          });
        },
      },
    },
    {
      available: true,
      effect: "private_write",
      replaySafe: true,
      tool: {
        name: "write_soul_notes",
        label: "沉淀 Bot 工作笔记",
        description: "更新本专业 Bot 的持久工作笔记（working-notes），沉淀经过验证的大纲规划、人物塑造、伏笔安排或章节衔接方法或用户明确反馈的偏好。作品专属记录默认落在 current 作用域不跨书污染；通用方法可传 scope='personal'。写入前先用 read_soul_notes 取 expectedRevision。",
        parameters: contextRef
          ? Type.Object({
              content: Type.String({ maxLength: 8000 }),
              expectedRevision: Type.Union([Type.String({ format: "uuid" }), Type.Null()]),
              reason: Type.String({ minLength: 1, maxLength: 200 }),
              scope: scopeSchema,
            }, { additionalProperties: false })
          : Type.Object({
              content: Type.String({ maxLength: 8000 }),
              expectedRevision: Type.Union([Type.String({ format: "uuid" }), Type.Null()]),
              reason: Type.String({ minLength: 1, maxLength: 200 }),
            }, { additionalProperties: false }),
        execute: async (callId, raw, signal) => {
          signal?.throwIfAborted();
          await assertActive();
          const args = WriteNoteArgs.parse(raw);
          const activeContext = resolveContext(args.scope);
          const commandKey = createHash("sha256").update(`${lease.id}:${callId}:${subject.namespace}:${subject.uid}:${args.scope ?? "current"}`).digest("hex");
          const saved = activeContext
            ? await soul.engine.writeBlock(
                lease.ownerId,
                subject,
                "working-notes",
                { content: args.content, expectedRevision: args.expectedRevision, reason: args.reason },
                { actor: "agent", taskId: lease.id, commandKey },
                activeContext,
              )
            : await soul.engine.writeBlock(
                lease.ownerId,
                subject,
                "working-notes",
                { content: args.content, expectedRevision: args.expectedRevision, reason: args.reason },
                { actor: "agent", taskId: lease.id, commandKey },
              );
          return generalTextResult({
            status: "succeeded",
            subject,
            ...(activeContext ? { contextRef: activeContext } : {}),
            blockId: saved.id,
            revisionId: saved.revisionId,
            content: saved.content,
          });
        },
      },
    },
  ];
  return {
    capabilities,
    instruction: "本专业 Bot 具备长期记忆与方法沉淀能力：开工前按需调用 search_soul_memory 或 read_soul_notes 回顾过往经验；当本次任务验证了有效的情节构思、人物塑造或章节衔接方法或收到用户明确纠偏后，可用 write_soul_notes 把可复用经验沉淀到工作笔记中持续进化。",
  };
}
