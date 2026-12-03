import { useEffect, useState, type ReactNode } from "react";
import { NovelReferenceRecommendations, type UseNovelReferences } from "../NovelReferenceRecommendations";
import { ChatToolExecutions } from "../ChatToolExecutions";
import { ChatMessage, type ChatMessageProps } from "../simulation/ChatMessage";
import { AgentMarkdown } from "./AgentMarkdown";
import { generalAgentTimeline, generalInputStatus, type GeneralAgentState } from "../../lib/general-agent-state";
import type { GeneralToolReceipt, MessagePart } from "../../lib/general-agent-contracts";
import { fetchGeneralToolReceipt } from "../../lib/general-agent-api";
import { toolResultText } from "../../lib/workbench-chat";
import { readAuth } from "../../lib/auth-storage";

const inputStatuses = { current_turn: "已应用到当前任务", next_task: "已安排为后续任务", pending: "已收到，等待应用", cancelled: "已取消，未应用" };
const toolStatuses = { succeeded: "完成", failed: "失败", cancelled: "已停止", unknown: "结果待确认", prepared: "等待执行", executing: "执行中" };

type Tool = GeneralAgentState["tools"][string];
export interface ToolContent {
  expand?: (tool: Tool) => boolean;
  summary?: (tool: Tool) => ReactNode;
  details?: (tool: Tool) => ReactNode;
  className?: (tool: Tool) => string | undefined;
  render?: (receipt: GeneralToolReceipt, tool: Tool) => ReactNode;
}
/** Real domain executions can share the conversation order without becoming assistant messages. */
export interface GeneralTimelineItem { readonly id: string; readonly createdAt: string; readonly content: ReactNode }
function ToolMessage({ sessionId, tool, content, onUseReferences, recommendation = false }: { sessionId: string; tool: Tool; content?: ToolContent; onUseReferences?: UseNovelReferences; recommendation?: boolean }) {
  const [open, setOpen] = useState(() => recommendation || !!content?.expand?.(tool)), [attempt, setAttempt] = useState(0);
  const [receipt, setReceipt] = useState<GeneralToolReceipt | null>(null), [error, setError] = useState<string | null>(null), [loading, setLoading] = useState(false);
  useEffect(() => {
    if (tool.name === "recommend_novel_references") setOpen(recommendation);
  }, [recommendation, tool.name]);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController(); setLoading(true); setError(null); setReceipt(null);
    void fetchGeneralToolReceipt(sessionId, tool.runId, tool.callId, controller.signal)
      .then(value => { if (!controller.signal.aborted) setReceipt(value); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "工具回执暂不可读取"); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [open, sessionId, tool.runId, tool.callId, tool.status, attempt]);
  const text = receipt && toolResultText(receipt.receipt);
  const args = receipt?.args && typeof receipt.args === "object" && !Array.isArray(receipt.args) ? receipt.args as Record<string, unknown> : undefined;
  const data = (receipt?.receipt as {details?: {purpose?: string}} | null)?.details;
  const summary = content?.summary?.(tool);
  return <details className={`ga-resource${content?.className?.(tool) ? ` ${content.className(tool)}` : ""}`} data-run-id={tool.runId} data-call-id={tool.callId} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{summary ?? <>{tool.label} · {toolStatuses[tool.status]}</>}</summary>{summary == null && tool.summary && <p role={tool.status === "failed" ? "alert" : undefined} className={tool.status === "failed" ? "ga-tool-error" : undefined}>{tool.summary}</p>}
    {open && loading && <p role="status">正在读取完整回执…</p>}
    {error && <p role="alert">{error} <button type="button" onClick={() => setAttempt(value => value + 1)}>重新读取回执</button></p>}
    {receipt && (content?.render?.(receipt, tool) ?? (recommendation ? <NovelReferenceRecommendations data={data} onUse={onUseReferences} />
      : (text ? tool.name === "sub_agent" ? <ChatToolExecutions tools={[{id: tool.callId, tool:tool.name, label:tool.label, ...(typeof args?.agent === "string" ? {agent:args.agent} : {}), args, result:text, status:tool.status === "failed" ? "error" : "completed"}]}/> : <AgentMarkdown text={text} /> : receipt.receipt != null ? <pre className="ga-message-text">{JSON.stringify(receipt.receipt, null, 2)}</pre> : <p>结果将随执行进度更新。</p>)))}
    {content?.details?.(tool)}
  </details>;
}

/** One timeline renderer for general and deconstruction conversations. */
export function GeneralAgentMessages({ state, sender, renderResource, onOpenProfile, memberFor, toolContent, timelineItems, onUseReferences }: {
  state: GeneralAgentState | null;
  onUseReferences?: UseNovelReferences;
  toolContent?: ToolContent;
  timelineItems?: ReadonlyArray<GeneralTimelineItem>;
  onOpenProfile?: ChatMessageProps["onOpenProfile"];
  memberFor?: (id: string) => ChatMessageProps["member"];
  sender: (runId: string) => { id?: string; name?: string; avatarUrl?: string } | undefined;
  renderResource?: (part: Extract<MessagePart, { type: "resource" }>, index: number) => ReactNode;
}) {
  const timeline: Array<ReturnType<typeof generalAgentTimeline>[number] | (GeneralTimelineItem & { kind: "external" })> = state ? generalAgentTimeline(state) : [];
  // General items keep their first-event sequence. A domain execution is inserted
  // into a time gap; progress updates never move either record.
  for (const item of [...timelineItems ?? []].sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))) {
    const index = timeline.findIndex(message => message.createdAt && Date.parse(message.createdAt) > Date.parse(item.createdAt));
    timeline.splice(index < 0 ? timeline.length : index, 0, { ...item, kind: "external" });
  }
  const recommendations = new Map(timeline.flatMap(message => message.kind === "tool" && message.name === "recommend_novel_references" ? [[message.runId, message.callId]] : []));
  return timeline.map(message => {
    if (message.kind === "external") return <div key={`external:${message.id}`} data-execution-id={message.id}>{message.content}</div>;
    if (message.kind === "tool") return <ToolMessage key={`${message.runId}:${message.callId}`} sessionId={state!.sessionId} tool={message} content={toolContent} onUseReferences={onUseReferences} recommendation={recommendations.get(message.runId) === message.callId} />;
    if (!message.parts.some(part => part.type === "resource" || part.text.trim())) return null;
    const author = message.sender ?? sender(message.runId);
    const presentation = message.presentation;
    const senderId = message.sender?.id ?? (message.role === "user" ? "user" : author?.id ?? "official");
    return <ChatMessage className={`ga-message is-${message.role}`} key={message.messageId}
      message={{ id: message.messageId, sessionId: state!.sessionId, senderId, senderName: message.role === "user" ? message.sender?.name ?? "你" : author?.name ?? "官方助手", kind: presentation?.kind ?? (message.role === "user" ? "user" : "agent"), content: "", action: presentation?.action ?? "", round: presentation?.round ?? -1, ts: presentation?.timestamp ?? 0 }}
      onOpenProfile={onOpenProfile} member={memberFor?.(senderId)}
      me={{ id: readAuth()?.userId, name: "你", hue: 208 }} avatarUrl={author?.avatarUrl}
      footer={message.role === "user" && <small className="ga-input-state">{inputStatuses[generalInputStatus(state!, message.messageId)]}</small>}>
      {message.parts.map((part, index) => part.type === "resource" ? renderResource?.(part, index) ?? <span key={index}>资料引用 · v{part.ref.revision}</span>
        : message.role === "assistant" ? <AgentMarkdown key={index} text={part.text} /> : <div className="ga-message-text" key={index}>{part.text}</div>)}
    </ChatMessage>;
  });
}
