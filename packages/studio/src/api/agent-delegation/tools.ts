import { Type, type Model, type Api } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { SkoobNativeModel } from "@skoob/core";

export const DELEGATION_INSTRUCTION = "需要多份资料比对、查找依据或独立核对人物与情节时，主动调用 delegate_task，把明确的资料核对目标交给独立助手，拿到证据后继续完成用户原任务。用户明确要求继续此前未完成的资料核对时，使用此前回执中的 taskId 作为 resumeTaskId；查进度不代表授权续跑，改变目标则用 objective 新建任务。简单问答和单次读取直接使用现有工具。写书、意图卡、大纲、确认、保存和正式拆书仍使用已有业务工具，资料核对不代表这些步骤完成。";

export function createDelegationTool(options: { execute: AgentTool["execute"] }): AgentTool {
  return { name: "delegate_task", label: "资料核对",
    description: "委派独立助手查找资料、比较多个来源或核对作品事实。使用当前选定模型和本会话授权的只读资料工具，返回依据、结论和未完成项；获得结果后继续当前创作或分析任务。正式写书和拆书使用原业务工具。",
    parameters: Type.Object({
      objective: Type.Optional(Type.String({ minLength: 1, maxLength: 6000, description: "新任务的核对目标；与 resumeTaskId 必须且只能填写一个。" })),
      resumeTaskId: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: "用户明确要求继续的原资料核对任务 ID；保持原目标与资料范围，与 objective 二选一。" })),
    }, { additionalProperties: false }),
    execute: options.execute };
}

/** Explicit deployment rollback; the product has no separate OMP selector or session allowlist. */
export function delegationEnabled() { return process.env.SKOOB_AGENT_DELEGATION_VERSION !== "legacy"; }

export function nativeModelFromSelected(model: Model<Api>): SkoobNativeModel {
  if (!["openai-completions", "openai-responses", "anthropic-messages"].includes(model.api)) {
    throw new Error(`SUBTASK_MODEL_API_UNSUPPORTED: 当前模型协议 ${model.api} 尚不支持资料委派，请使用原工具继续；没有切换模型。`);
  }
  const outputLimitKnown = (model as Model<Api> & { outputLimitKnown?: boolean }).outputLimitKnown;
  return { id: model.id, api: model.api as SkoobNativeModel["api"], baseUrl: model.baseUrl,
    reasoning: model.reasoning, contextWindow: model.contextWindow, maxTokens: model.maxTokens,
    ...(outputLimitKnown === undefined ? {} : { outputLimitKnown }),
    ...(model.headers ? { headers: model.headers } : {}), ...(model.compat ? { compat: model.compat as Record<string, unknown> } : {}) };
}
