import { callAgent, type AgentRequest, type AgentResponse, type AgentEvent, type SessionMessage, type ToolExecution } from "./api";
import { buildAgentDirective } from "../types/experts";
import type { PendingFile, Summoned } from "../types/composer";
import { readThinkingChoice } from "../lib/model-choice";
import type { ModelChoice } from "../hooks/use-composer-data";

export type IntentDraftMode = "sequel" | "remold" | "mixed" | "fresh" | "fanfic";

/** 二创继承范围三档（与模式正交）：full 全盘 / style-only 只借写法 / none 不借。 */
export type IntentInheritScope = "full" | "style-only" | "none";

export const INHERIT_SCOPE_LABELS: Readonly<Record<IntentInheritScope, string>> = {
  full: "全盘继承", "style-only": "只借写法", none: "不借",
};

export interface WorkbenchReviewAction {
  readonly label: string;
  readonly description?: string;
  readonly disabled: boolean;
  readonly onConfirm: () => void;
}

export interface WorkbenchMessageInput {
  readonly text: string;
  readonly summoned: Summoned;
  readonly files: ReadonlyArray<PendingFile>;
  readonly model: ModelChoice | null;
  readonly thinking?: boolean;
  readonly brainstormCardId?: string;
  /** 用户点击二创方向快捷入口，仅用于建书前的意图卡。 */
  readonly intentDraftMode?: IntentDraftMode;
  /** 继承范围档位（建书意图用）：缺省由后端按模式推导。 */
  readonly intentInheritScope?: IntentInheritScope;
  /** 当前追问中用户点击的选项；提交失败时保留输入草稿。 */
  readonly intentOption?: string;
}

export function novelSourceIds(summoned: Summoned): string[] {
  return [...new Set([
    ...summoned.skills.map(skill => skill.id).filter(id => id.startsWith("novel-source-")),
    ...summoned.caps.filter(cap => cap.ref.kind === "cloud-template").map(cap => cap.ref.id),
  ])];
}

export function hasNovelSource(summoned: Summoned): boolean {
  return novelSourceIds(summoned).length > 0;
}

/** 与对话页相同的输入契约：不能把可见的编队、附件和模型选择丢掉。 */
export function workbenchMessageParams(input: WorkbenchMessageInput): Pick<AgentRequest, "instruction" | "requestedSkills" | "selectedSkillAssetIds" | "selectedSkillVersions" | "capabilityRefs" | "attachments" | "model" | "service" | "brainstormCardId" | "thinking"> {
  const directive = buildAgentDirective(input.summoned.agents);
  const text = input.text.trim() || (input.files.length ? "请查看附件，说明可读取的内容，并询问我希望如何处理；不要自行启动完整拆书或创作。" : "");
  return {
    instruction: directive ? `${directive}\n\n${text}` : text,
    requestedSkills: input.summoned.skills.map((s) => s.id),
    selectedSkillAssetIds: input.summoned.skills.filter(skill => skill.assetId && !skill.sourceGraphId).map(skill => skill.assetId!),
    selectedSkillVersions: Object.fromEntries(input.summoned.skills.filter(skill => skill.assetId && skill.version !== undefined && !skill.sourceGraphId).map(skill => [skill.assetId!, skill.version!])),
    capabilityRefs: input.summoned.caps.map((c) => c.ref),
    attachments: input.files.map(({ id, filename, mediaType, dataUrl }) => ({ id, filename, mediaType, dataUrl })),
    ...(input.model ? { model: input.model.id, service: input.model.service } : {}),
    ...(input.brainstormCardId ? { brainstormCardId: input.brainstormCardId } : {}),
    thinking: input.thinking ?? (readThinkingChoice() !== false),
  };
}

export function requireAgentSuccess(response: AgentResponse): AgentResponse {
  if (response.error) throw new Error(response.error.message || "智能体请求失败");
  return response;
}

export async function discussWorkbench(input: WorkbenchMessageInput, sessionId: string, bookId: string, onJob?: (id: string) => void): Promise<AgentResponse> {
  return requireAgentSuccess(await callAgent({
    ...workbenchMessageParams(input), sessionId, activeBookId: bookId,
    sessionKind: "book", background: true,
  }, onJob));
}

export interface CopilotMessage {
  readonly id: string;
  readonly role: "agent" | "user" | "system";
  readonly author?: string;
  readonly senderId?: string;
  readonly content: string;
  readonly toolExecutions?: ReadonlyArray<ToolExecution>;
  readonly error?: string;
}

export function toolsFrom(value: ReadonlyArray<unknown> | undefined): ToolExecution[] {
  return (value ?? []).filter((v): v is ToolExecution => !!v && typeof v === "object" && typeof (v as ToolExecution).id === "string" && typeof (v as ToolExecution).tool === "string")
    .map(tool => tool.tool === "novel_loop_error" ? { ...tool, status: "error", error: tool.error || toolResultText(tool.result) || "创作编排失败" } : tool);
}
function mergeTools(previous: ReadonlyArray<ToolExecution> = [], incoming: ReadonlyArray<ToolExecution> = []): ToolExecution[] {
  const all = new Map(previous.map(t => [t.id, t]));
  for (const tool of incoming) all.set(tool.id, { ...all.get(tool.id), ...tool });
  return [...all.values()];
}
export function toolResultText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const content = (value as { content?: unknown }).content;
  return Array.isArray(content) ? content.flatMap(v => v?.type === "text" && typeof v.text === "string" ? [v.text] : []).join("\n") : "";
}
export function restoreCopilotMessages(messages: ReadonlyArray<SessionMessage>): CopilotMessage[] {
  return messages.map((m, i) => ({ id: m.id ?? `restored-${i}`, ...(m.senderId ? { senderId: m.senderId } : m.role === "user" ? { senderId: "legacy-author" } : {}), role: m.role === "user" ? "user" : m.role === "system" ? "system" : "agent", ...(m.senderName ? { author: m.senderName } : m.role === "user" ? { author: "作者（旧记录）" } : {}), content: m.content, toolExecutions: toolsFrom(m.toolExecutions) }));
}
export function reduceCopilotEvent(message: CopilotMessage, event: AgentEvent, sessionId: string | null): CopilotMessage {
  const d = (event.data ?? {}) as Record<string, unknown>;
  if (!sessionId || d.sessionId !== sessionId) return message;
  if (event.type === "draft:delta" && typeof d.text === "string") return { ...message, content: message.content + d.text };
  if ((event.type === "tool:start" || event.type === "tool:end") && typeof d.id === "string" && typeof d.tool === "string") {
    const tool: ToolExecution = event.type === "tool:start"
      ? { id: d.id, tool: d.tool, ...(typeof d.label === "string" ? { label: d.label } : {}), args: d.args as ToolExecution["args"], status: "running" }
      : { id: d.id, tool: d.tool, status: d.isError ? "error" : "completed", result: toolResultText(d.result), ...(d.isError ? { error: toolResultText(d.result) || "工具执行失败" } : {}) };
    return { ...message, toolExecutions: mergeTools(message.toolExecutions, [{ ...tool, ...(typeof d.agent === "string" ? { agent: d.agent } : {}) }]) };
  }
  return message;
}
export function finishCopilotMessage(message: CopilotMessage, response: AgentResponse): CopilotMessage {
  requireAgentSuccess(response);
  // 请求已正常结束，就不会还有工具在跑；实时 tool:end 丢了也不能让卡片永远停在「执行中」。
  const tools = mergeTools(message.toolExecutions, response.details?.toolExecutions)
    .map(tool => tool.status === "running" ? { ...tool, status: "completed" as const } : tool);
  const content = response.response?.trim() || message.content;
  if (!content && !tools.length) throw new Error("智能体没有返回回复或工具结果，请重试。");
  return { ...message, content, toolExecutions: tools };
}
