import { Type, type TSchema, type Static } from "@sinclair/typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { GeneralAttachmentService } from "./attachments.js";
import type { GeneralToolEffect } from "./policy.js";

export interface GeneralCapability {
  tool: AgentTool;
  effect: GeneralToolEffect;
  available: boolean;
  /** Shared only when the host guarantees an independent read; default exclusive. */
  concurrency?: "shared" | "exclusive";
  /** Host guarantee: repeating the same logical call cannot duplicate its effect. */
  replaySafe?: boolean;
  /** Check preconditions before a side-effect ledger entry is started. */
  preflight?: (args: unknown) => Promise<void>;
  /** Verified files staged by this tool, committed atomically with its receipt. */
  artifacts?: (callId: string) => Promise<import("../../db/general-agent-store.js").StoredGeneralArtifact[]>;
  /** Resolve from the authenticated host context; do not trust actor IDs in model arguments. */
  resources?: (args: unknown) => Promise<{ id: string; accessible: boolean }[]>;
}
export function generalTextResult(value: unknown) {
  const text = JSON.stringify(value) ?? "null";
  // Text and structured receipt share the same durable JSON representation.
  const details: JsonValue = JSON.parse(text);
  return { content: [{ type: "text" as const, text }], details };
}
function readTool<T extends TSchema>(name: string, description: string, parameters: T, execute: (args: Static<T>) => Promise<unknown>): GeneralCapability {
  return { available: true, effect: "read", concurrency: "shared", tool: { name, description, label: name, parameters,
    execute: async (_callId, args) => generalTextResult(await execute(args)) } as AgentTool };
}
const Ref = { attachmentId: Type.String({ minLength: 1, maxLength: 256 }), revision: Type.Integer({ minimum: 1 }) };
export function createAttachmentTools(service: GeneralAttachmentService, ownerId: string, sessionId: string): GeneralCapability[] {
  const tools = [
    readTool("list_attachments", "列出本会话可访问的持久附件 ID、版本、类型、解析状态。无需用户再次上传历史附件。", Type.Object({}, { additionalProperties: false }),
      () => service.list(ownerId, sessionId)),
    readTool("get_document_outline", "读取指定附件的章节/页码目录与可追溯原文范围；目录不代表已分析正文。", Type.Object(Ref, { additionalProperties: false }),
      args => service.outline(ownerId, sessionId, args.attachmentId, args.revision)),
    readTool("read_attachment", "按附件 ID 和版本读取原文，可指定章节。返回引用、truncated 和 nextCursor；需要更多内容时用 nextCursor 继续读取。", Type.Object({ ...Ref,
      chapterId: Type.Optional(Type.String()), cursor: Type.Optional(Type.Integer({ minimum: 0 })),
      maxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 24_000 })),
    }, { additionalProperties: false }), args => service.read(ownerId, sessionId, args)),
    readTool("search_attachment", "在指定附件中查找原文，返回带引用的匹配片段和搜索分页；不能据此声称已完整阅读或分析全书。", Type.Object({ ...Ref,
      query: Type.String({ minLength: 1, maxLength: 200 }), cursor: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    }, { additionalProperties: false }), args => service.search(ownerId, sessionId, args)),
  ];
  return tools.map(capability => capability.tool.name === "list_attachments" ? capability : ({ ...capability,
    resources: async (raw: unknown) => {
      const args = raw as { attachmentId: string; revision: number };
      try { await service.get(ownerId, sessionId, args.attachmentId, args.revision); return [{ id: args.attachmentId, accessible: true }]; }
      catch { return [{ id: args.attachmentId, accessible: false }]; }
    },
  }));
}

const Question = Type.Object({ question: Type.String({ minLength: 1, maxLength: 2000 }),
  options: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 6 })),
}, { additionalProperties: false });
export function createGeneralQuestionTool(ask: (input: Static<typeof Question>, callId: string) => Promise<{ questionId: string; revision: number }>): GeneralCapability {
  return { available: true, effect: "private_write", replaySafe: true, tool: {
    name: "request_user_input", label: "补充信息", description: "仅在缺少决定性信息或授权时提问。问题持久保存并暂停任务，等待真实用户回答；超时不等于同意。",
    parameters: Question,
    async execute(_id, raw) {
      const args = raw as Static<typeof Question>; // pi-agent-core validates the declared schema before execute.
      return generalTextResult({ status: "waiting_user", ...args, ...await ask(args, _id) });
    },
  } };
}
