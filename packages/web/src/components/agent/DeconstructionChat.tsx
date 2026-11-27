import { AgentInteractionPanel, type AgentInteractionActivity } from "./AgentInteractionPanel";
import { useDeconstructionActivity, type DeconstructionProcessLines } from "../../hooks/use-deconstruction-activity";
import type { DeconstructionExecution } from "../../lib/api";
import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { DeconstructionResourceRef } from "./DeconstructionResource";
import { fetchOfficialPersonas, type PublicPersona } from "../../lib/official-personas";
import { useAgentConversation, type AgentConversationController } from "../../hooks/use-agent-conversation";
import { DeconstructionActivityLog } from "./DeconstructionActivityLog";

/** The book view supplies its identity and suggested instructions. Interaction
 * state, questions, resources and recovery share the canonical controller. */
type DeconstructionChatProps = {
  sourceId: string; title: string; onProgress: () => void;
  onOpenResource?: (resource: DeconstructionResourceRef) => void; activity?: AgentInteractionActivity; interactionKey?: unknown;
  conversation?: AgentConversationController;
  /** Ordinary source logs belong only to the exact accepted background execution. */
  activityLog?: DeconstructionProcessLines;
  execution?: DeconstructionExecution;
  failureDetail?: string;
  taskRunning?: boolean;
  /** 页面级任务操作与快捷提示共用输入框外的一行。 */
  interactionExtra?: ReactNode;
  /** 真实失败或请求错误；常态进度由日志和书级状态表达。 */
  interactionNotice?: ReactNode;
  /** 页面自己出了 暂停/继续/重试 主按钮时置真，快照里那三枚不再重复渲染。 */
  commandActionsOwned?: boolean;
};
export function DeconstructionChat(props: DeconstructionChatProps) {
  return props.conversation ? <DeconstructionConversation {...props} conversation={props.conversation} /> : <BoundDeconstructionConversation {...props} />;
}
function BoundDeconstructionConversation(props: DeconstructionChatProps) {
  const conversation = useAgentConversation({ session: { kind: "source", sourceId: props.sourceId }, activity: props.activity, interactionKey: props.interactionKey, onProgress: props.onProgress });
  // 面板自带活动流订阅：从任何入口打开（智能体会话、剧场跳转等）都能看到
  // 滚动执行行；401/403（未登录/非属主）由 hook 内熔断，不会空转重试。
  const activity = useDeconstructionActivity(props.sourceId, props.onProgress, props.execution);
  return <DeconstructionConversation {...props} activityLog={props.activityLog ?? activity.log} execution={activity.execution} conversation={conversation} />;
}
export function DeconstructionConversation({ sourceId, onOpenResource, conversation, activityLog, execution, failureDetail, taskRunning, interactionExtra, interactionNotice, commandActionsOwned }: Pick<DeconstructionChatProps, "title" | "onOpenResource" | "activityLog" | "execution" | "failureDetail" | "taskRunning" | "interactionExtra" | "interactionNotice" | "commandActionsOwned"> & { sourceId?: string; conversation: AgentConversationController }) {
  const [suggestion, setSuggestion] = useState(""), [persona, setPersona] = useState<PublicPersona>();
  useEffect(() => {
    let active = true;
    void fetchOfficialPersonas().then(result => { if (active) setPersona(result.personas.find(item => item.id === "tianwang")); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  useEffect(() => { if (conversation.latestInput) setSuggestion(""); }, [conversation.latestInput?.messageId]);
  const statuses = { running: "拆书执行中", completed: "本次拆书已完成", partial: "本次拆书已停止，已有成果保留", failed: "本次拆书中断" };
  const sourceLines: DeconstructionProcessLines = activityLog?.length ? activityLog : execution ? [{ id: execution.id, kind: "activity", at: Date.parse(execution.operation?.at ?? execution.startedAt),
    label: execution.operation?.label ?? statuses[execution.status], detail: execution.operation?.detail,
    ...(execution.status === "failed" ? { level: "error" as const } : {}), ...(execution.status === "completed" ? { done: true } : {}) }] : [];
  const lines = execution?.status === "failed" ? sourceLines.map(line => ({ ...line, level: "error" as const })) : sourceLines;
  const summary = <><DeconstructionActivityLog lines={lines} running={execution?.status === "running" && (taskRunning ?? true)} inline /><ChevronRight className="dcw-execution-chevron" size={14} aria-hidden="true" /></>;
  const origin = execution?.origin;
  const matches = (tool: { runId: string; callId: string }) => Boolean(origin && origin.sessionId === conversation.state?.sessionId && origin.runId === tool.runId && origin.callId === tool.callId);
  const bound = origin && Object.values(conversation.state?.tools ?? {}).some(matches);
  const failure = execution?.status === "failed" ? failureDetail ?? execution.operation?.detail : undefined;
  const failureContent = failure ? <p className="dcw-operation-error" role="alert">{failure}</p> : undefined;
  const timelineItems = execution && !bound ? [{ id: execution.id, createdAt: execution.startedAt,
    content: <details className="dcw-execution" aria-label="拆书执行详情"><summary>{summary}</summary>
      <p>{statuses[execution.status]}</p>
      {failureContent ?? (execution.operation && <p>{execution.operation.label}{execution.operation.detail ? ` · ${execution.operation.detail}` : ""}</p>)}
    </details> }] : undefined;
  // 任务操作不依赖聊天连接，断线时仍可暂停或恢复后台任务。
  const controls = (interactionExtra || sourceId) && <div className="dcw-assistant-controls">
    <div className="dcw-compose-actions">{interactionExtra}{sourceId && <div className="dcw-chat-suggestions" aria-label="快捷提问">{["当前拆到哪里了？", "再拆10章"].map(text => <button type="button" key={text} disabled={conversation.activity?.running} onClick={() => setSuggestion(text)}>{text}</button>)}</div>}</div>
  </div>;
  return <aside className="dcw-chat" aria-label="拆书智能体">
    <header><strong>{persona?.name ?? "天王·阿伟"} · 拆书助手</strong></header>
    <AgentInteractionPanel conversation={conversation} messagesClassName="dcw-chat-messages"
      messageOptions={{ toolContent: bound ? { summary: tool => matches(tool) ? summary : undefined, className: tool => matches(tool) ? "dcw-execution" : undefined, details: tool => matches(tool) ? failureContent : undefined } : undefined, timelineItems }}
      followOutputKey={execution ? `${execution.id}:${execution.status}:${bound ? "tool" : "execution"}` : undefined}
      sender={() => ({ id: "tianwang", name: persona?.name ?? "天王·阿伟", avatarUrl: persona?.avatarUrl })}
      beforeMessages={!conversation.state?.messages.length && <p className="dcw-chat-welcome">{sourceId ? persona?.welcome ?? "可以问当前进度，或告诉我“再拆10章”。原文和已有分析会保留。" : "正在承接拆书要求，助手的输出和处理进度会实时显示在这里。"}</p>}
      afterMessages={interactionNotice}
      composerOptions={{ suggestion, officialPersonaId: "tianwang", capabilityRefs: sourceId ? [{ kind: "source", id: sourceId }] : undefined, placeholder: "与这本书的拆书助手聊聊…" }}
      onOpenResource={onOpenResource} resourceList={{ title: "文件与产物", className: "dcw-chat-files", buttonClassName: "dcw-chat-resource", open: false }}
      showRunHistory={false} showResourceList={false} showUnreferencedResources={false}
      interactionExtra={controls}
      commandActionsOwned={commandActionsOwned} hideStatusPulse={Boolean(execution || commandActionsOwned || interactionExtra)} />
  </aside>;
}
