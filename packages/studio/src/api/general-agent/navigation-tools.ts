import { Type } from "@earendil-works/pi-ai";
import { generalTextResult, type AgentMessageInput, type GeneralCapability } from "@skoob/core";

import { selectedPromptReferences } from "./prompt-references.js";
import type { NovelSourceSelection } from "../novel-source-service.js";

/** Opens the existing creation surface; it never creates a book or approves a step. */
export function creationNavigationCapability(input: AgentMessageInput,
  resolveSources?: (bookIds: readonly string[]) => Promise<readonly NovelSourceSelection[]>): GeneralCapability {
  return { available: true, effect: "read", replaySafe: true, tool: {
    name: "open_novel_creation", label: "进入小说创作",
    description: "用户明确要求开始创作【长篇】小说时，立即进入工作台的意图阶段，不要求先在聊天确定书名、母本、完整设定或篇幅。选书和需求继续在工作台确认，导航不创建作品或启动生成。短篇小说（一次成篇）不用此工具，走 propose_short_creation，流程留在聊天里完成。已选book-team图谱会自动作为参考资料带入工作台，未拆完或未发布的图谱不填sourceBookIds；只有明确指定已发布母本时才传其真实graphId。尚未明确的书名或参考要求写入instruction，在工作台继续选书，不猜编号。instruction汇总已明确要求。普通聊天、分析、拆书、短段落改写不调用。",
    parameters: Type.Object({ instruction: Type.String({ minLength: 1, maxLength: 20000 }),
      sourceBookIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 16 })) }, { additionalProperties: false }),
    execute: async (_id, args) => {
      const request = args as { instruction: string; sourceBookIds?: string[] };
      const bookIds = request.sourceBookIds ?? [];
      if (bookIds.length && !resolveSources) throw new Error("母本选择解析不可用，请重试");
      const sources = await resolveSources?.(bookIds) ?? [];
      return generalTextResult({ status: "succeeded", summary: "正在打开创作页面，请在该页面继续整理和确认创作意图。",
      destination: { kind: "creation", instruction: (args as { instruction: string }).instruction, messageId: input.messageId, mode: input.creationMode ?? "guided",
        ...(sources.length ? { novelSources: sources.map(s => ({ skillId: s.skillId, title: s.title, graphId: s.graphId })) } : {}),
        ...(input.capabilityRefs.some(ref => ref.kind === "template-resource") ? { templateResourceIds: input.capabilityRefs.filter(ref => ref.kind === "template-resource").map(ref => ref.id) } : {}),
        ...(selectedPromptReferences(input.capabilityRefs).length ? { promptRefs: selectedPromptReferences(input.capabilityRefs) } : {}) } });
    },
  } };
}
