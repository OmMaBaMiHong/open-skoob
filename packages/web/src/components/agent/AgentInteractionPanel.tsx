import { Fragment, useMemo, useState, type ComponentProps, type ReactNode, type Ref } from "react";
import { ExecutionPulse } from "../ExecutionPulse";
import { useFollowOutput } from "../../hooks/use-follow-output";
import type { AgentInteractionActivity } from "../../lib/general-agent-state";
import "../../styles/agent-interaction.css";
import type { AgentInteractionCommand, AgentInteractionSnapshot } from "../../lib/general-agent-contracts";
import { AgentInteractionActions } from "./AgentInteractionActions";
import { GeneralComposer } from "./GeneralComposer";
import { GeneralAgentMessages } from "./GeneralAgentMessages";
import { conversationResourceTitle, type AgentConversationController, type AgentConversationResource } from "../../hooks/use-agent-conversation";
import { retryGeneralAttachment } from "../../lib/general-agent-api";
import { WorkTeamPanel } from "./WorkTeamPanel";
import { workTeamComposerContext, type WorkTeamComposerSelection } from "../../lib/work-team-composer";
import { ReviewActionCard } from "../ReviewActionCard";
import type { WorkbenchReviewAction } from "../../lib/workbench-chat";

export type { AgentInteractionActivity } from "../../lib/general-agent-state";
type Interaction = { snapshot: AgentInteractionSnapshot; busy?: boolean; reviewDisabled?: boolean; onView?: () => void;
  onAction: (kind: AgentInteractionCommand["kind"], feedback?: string) => void };
type ComposerContentOptions = Pick<ComponentProps<typeof GeneralComposer>, "context" | "artifactScope" | "thinkingControl" | "skillDomain" | "placeholder" | "officialPersonaId" | "suggestion" | "strategy" | "capabilityRefs" | "banner" | "onAccepted" | "onRequireLogin" | "toolbar" | "autoRun" | "onAutoRunChange" | "autoRunDisabled" | "transport" | "bookContext" | "theater" | "initialSummoned" | "initialDistill" | "onSummonedChange" | "graphId" | "disabled" | "profileSelection" | "initialMessage" | "autoSendInitial" | "tools" | "attachmentButton" | "capabilityMenuKinds" | "presentation" | "homeToolStyle" | "videoModelOptions" | "onComposerMenuControl" | "onPromptCommand">;
interface PanelLayout { messagesClassName?: string; inputClassName?: string; containerRef?: Ref<HTMLDivElement> }
interface CanonicalPanel extends PanelLayout {
  conversation: AgentConversationController;
  sender?: ComponentProps<typeof GeneralAgentMessages>["sender"];
  messageOptions?: Pick<ComponentProps<typeof GeneralAgentMessages>, "onOpenProfile" | "memberFor" | "toolContent" | "timelineItems">;
  beforeMessages?: ReactNode; afterMessages?: ReactNode;
  /** Additional streamed domain content shares the conversation's follow behavior. */
  followOutputKey?: unknown;
  composerOptions?: ComposerContentOptions;
  reviewDisabled?: boolean; onView?: () => void;
  reviewAction?: WorkbenchReviewAction;
  /** Contextual confirmation can use the same action row for the item being read. */
  confirmation?: { label: string; disabled?: boolean; onConfirm: () => void } | null;
  /** 页面级快捷操作（刷新进度/拉支线…）：摆进内置操作卡的主按钮同一行——
      快捷操作一个区域统一管理（用户裁决 2026-10-20）。 */
  interactionExtra?: ReactNode;
  /** 页面自己出了 暂停/继续生成/重试 主按钮（interactionExtra 里）时置真：
      快照里这三枚命令按钮不再重复渲染，审阅类（通过/退回）不受影响。 */
  commandActionsOwned?: boolean;
  /** 页面操作块自己承担状态显示时置真：面板不再另画一行状态（单一状态源）。 */
  hideStatusPulse?: boolean;
  /** The same task controller can place its run toggle in the existing configuration card. */
  executionControls?: "inline" | "external";
  renderResource?: (resource: AgentConversationResource, index: number) => ReactNode;
  onOpenResource?: (resource: AgentConversationResource) => void;
  resourceList?: { title?: string; className?: string; buttonClassName?: string; open?: boolean };
  showRunHistory?: boolean;
  /** Message references stay inline; files without a message reference remain directly accessible. */
  showResourceList?: boolean;
  /** Compact surfaces keep expert selection in the composer instead of a separate team panel. */
  showWorkTeam?: boolean;
  workTeamInMessages?: boolean;
  /** 会话里未被消息引用的附件默认以 chip 形式跟在消息后；拆书页等原文入口在
   * 页头承担展示职责的页面置 false，避免重复/残留上传挡住执行消息。 */
  showUnreferencedResources?: boolean;
}
const statuses = { queued: "已接收", waiting_resources: "等待附件", running: "执行中", waiting_user: "等你回答", waiting_external: "任务进行中",
  cancelling: "正在停止", succeeded: "本轮处理结束", failed: "执行失败", cancelled: "已停止", interrupted: "需要恢复处理" };

/** Owns history, question, execution/actions, recovery and the one input. Domain
 * views may provide sender identity and resource/intent content, not controllers. */
export function AgentInteractionPanel(props: CanonicalPanel) {
  const conversation = props.conversation;
  const confirmation = props.confirmation;
  const teamDraftScope = `${conversation.scope}:${conversation.sessionId ?? ""}`;
  const [teamDraft, setTeamDraft] = useState<{ scope: string; selection?: WorkTeamComposerSelection } | null>(null);
  const teamSelection = teamDraft?.scope === teamDraftScope ? teamDraft.selection : undefined;
  const [history, setHistory] = useState<{ scope: string; loading: boolean; error?: string } | null>(null);
  const scope = conversation.scope, cursor = conversation.state?.cursor, activity = conversation.activity;
  const interaction: Interaction | undefined = conversation.interaction ? { ...conversation.interaction, reviewDisabled: props.reviewDisabled || !conversation.reviewReady,
    onView: conversation.interaction.snapshot.status === "awaiting_review" && !conversation.reviewReady ? props.onView : undefined } : undefined;
  const actions = (interaction?.snapshot.actions ?? []).filter(action => {
    if ((props.reviewAction || confirmation !== undefined) && (action.kind === "confirm" || action.kind === "reject")) return false;
    if (props.commandActionsOwned && ["pause", "resume", "retry"].includes(action.kind)) return false;
    return props.executionControls !== "external" || action.kind === "confirm" || action.kind === "reject";
  });
  if (confirmation && !props.reviewAction) actions.unshift({ kind: "confirm", label: confirmation.label });
  const [questionTarget, setQuestionTarget] = useState<HTMLDivElement | null>(null);
  const followContent = useMemo(() => [cursor, props.followOutputKey], [cursor, props.followOutputKey]);
  const follow = useFollowOutput(scope, followContent, true);
  const current: AgentInteractionActivity | undefined = activity ?? (interaction ? { running: interaction.snapshot.running, message: interaction.snapshot.message } : undefined);
  // 等附件的任务解析失败：等待条降级为失败态，提供原附件重试（成功后任务自动
  // 排队续跑，消息不必重发）。失败不透出会变成无限转圈（2026-10-27 拆书事故）。
  const attachmentFailure = current?.attention?.kind === "attachment_failed" ? current.attention : undefined;
  const [attachmentRetry, setAttachmentRetry] = useState<{ busy: boolean; error?: string }>({ busy: false });
  const retryFailedAttachments = async () => {
    if (!conversation.sessionId || !attachmentFailure) return;
    setAttachmentRetry({ busy: true });
    try {
      for (const item of attachmentFailure.items) await retryGeneralAttachment(conversation.sessionId, item.id, item.revision);
      await conversation.refresh();
      setAttachmentRetry({ busy: false });
    } catch (error) {
      setAttachmentRetry({ busy: false, error: error instanceof Error ? error.message : "附件重试失败，请稍后再试" });
    }
  };
  // 历史会话里的失败附件（对应 run 可能已取消/结束）同样要能就地重试：
  // 重试成功后附件恢复可读，重新发送即可继续，不再撞「附件处理失败」。
  const retryAttachment = (item: { id: string; revision: number }) => async () => {
    if (!conversation.sessionId || attachmentRetry.busy) return;
    setAttachmentRetry({ busy: true });
    try {
      await retryGeneralAttachment(conversation.sessionId, item.id, item.revision);
      await conversation.refresh();
      setAttachmentRetry({ busy: false });
    } catch (error) {
      setAttachmentRetry({ busy: false, error: error instanceof Error ? error.message : "附件重试失败，请稍后再试" });
    }
  };
  const composerActivity = props.executionControls === "external" && activity?.controlOwner !== "conversation" && activity
    ? { ...activity,onStop: undefined } : activity;
  const resource = (item: AgentConversationResource, index: number) => {
    if (props.renderResource) return props.renderResource(item, index);
    const chip = <button type="button" className={props.resourceList?.buttonClassName ?? "ga-resource"}
      disabled={!props.onOpenResource} onClick={() => props.onOpenResource?.(item)}>
      {conversationResourceTitle(item)} · 版本 {item.resource.revision}
    </button>;
    if (item.kind !== "attachment" || item.resource.status !== "failed") return chip;
    const failureMessage = item.resource.error?.message;
    return <Fragment key={index}>
      <span className="ga-resource ga-attachment-failed" title={failureMessage} role="alert">
        {conversationResourceTitle(item)} · 解析失败{failureMessage ? `：${failureMessage}` : ""}
      </span>
      <button type="button" className={props.resourceList?.buttonClassName ?? "ga-resource"}
        disabled={attachmentRetry.busy} onClick={retryAttachment({ id: item.resource.id, revision: item.resource.revision })}>
        {attachmentRetry.busy ? "正在重试…" : "重试解析"}
      </button>
    </Fragment>;
  };
  const referencedResources = new Set(conversation.state?.messages.flatMap(message => message.parts.flatMap(part =>
    part.type === "resource" ? [`${part.ref.kind}:${part.ref.id}:${part.ref.revision}`] : [])));
  const latestRunId = Object.values(conversation.state?.runs ?? {}).at(-1)?.id ?? conversation.runs.at(-1)?.id;
  // 任务记录跟消息同序：以各 run 最后一条消息的时间为锚，经 timelineItems 插回
  // 对话流中它发生的位置（与拆书页领域执行同一机制）；锚不到消息的老 run 仍留在消息末尾。
  const runRecord = (run: AgentConversationController["runs"][number]) => {
    const tools = Object.values(conversation.state?.tools ?? {}).filter(tool => tool.runId === run.id);
    if (run.status === "succeeded" && !tools.length && !run.summary) return null;
    const exposeFailure = (run.status === "failed" || run.status === "interrupted") && Boolean(run.summary);
    return <details className="ga-resource ga-run" aria-label="任务进度" open={exposeFailure || undefined}><summary>{statuses[run.status]} · 任务记录</summary>
      {run.summary && <p className={exposeFailure ? "ga-run-error" : undefined}>{run.summary}</p>}{run.progress && <p>{run.progress.label} · {run.progress.current} / {run.progress.total}</p>}
    </details>;
  };
  const inlineRunIds = new Set<string>();
  const runTimelineItems = props.showRunHistory === false ? [] : conversation.runs.flatMap(run => {
    const anchor = conversation.state?.messages.filter(message => message.runId === run.id).at(-1)?.createdAt;
    const record = runRecord(run);
    if (!anchor || !record) return [];
    inlineRunIds.add(run.id);
    return [{ id: `run:${run.id}`, createdAt: anchor, content: record }];
  });
  const workTeam = props.showWorkTeam !== false && conversation.binding?.kind === "book"
    ? <WorkTeamPanel conversation={conversation} selection={teamSelection} onSelectionChange={selection => setTeamDraft({ scope: teamDraftScope, selection })} />
    : null;
  return <div className="agent-interaction" data-agent-interaction ref={props.containerRef}>
    <section className={`agent-interaction-messages ${props.messagesClassName ?? ""}`} aria-label="会话内容" ref={follow.ref} onScroll={follow.onScroll}>
      <>
        {props.beforeMessages}
        {conversation.connecting && <p role="status">正在连接会话…</p>}
        {conversation.connection === "loading" && <p role="status">正在恢复会话…</p>}
        {conversation.state?.historyCursor && <button type="button" className="ga-resource" disabled={history?.scope === scope && history.loading}
          onClick={async event => {
            const container = event.currentTarget.closest("section");
            const height = container?.scrollHeight ?? 0, top = container?.scrollTop ?? 0;
            setHistory({ scope, loading: true });
            try {
              await conversation.loadOlder();
              requestAnimationFrame(() => { if (container) container.scrollTop = top + container.scrollHeight - height; });
              setHistory({ scope, loading: false });
            } catch (error) { setHistory({ scope, loading: false, error: error instanceof Error ? error.message : "历史读取失败，请重试" }); }
          }}>{history?.scope === scope && history.loading ? "正在读取历史…" : "加载更早消息"}</button>}
        {history?.scope === scope && history.error && <p role="alert">{history.error}</p>}
        <GeneralAgentMessages {...props.messageOptions} timelineItems={[...(props.messageOptions?.timelineItems ?? []), ...runTimelineItems]} onUseReferences={conversation.addCapabilities} state={conversation.state} sender={props.sender ?? (() => undefined)} renderResource={(part, index) => {
          const item = conversation.resources.find(item => item.kind === part.ref.kind && item.resource.id === part.ref.id && item.resource.revision === part.ref.revision);
          return item ? <Fragment key={index}>{resource(item, index)}</Fragment> : <span key={index}>引用文件暂不可用 · 版本 {part.ref.revision}</span>;
        }} />
        {conversation.question?.action && <div className="ga-intent-slot" ref={setQuestionTarget} />}
        {props.showResourceList === false && props.showUnreferencedResources !== false && conversation.resources.filter(item => !referencedResources.has(`${item.kind}:${item.resource.id}:${item.resource.revision}`))
          .map((item, index) => <Fragment key={`${item.kind}:${item.resource.id}:${item.resource.revision}`}>{resource(item, index)}</Fragment>)}
        {props.afterMessages}
        {props.workTeamInMessages && workTeam}
        {conversation.runs.map(run => {
          if (inlineRunIds.has(run.id)) return null;
          const tools = Object.values(conversation.state?.tools ?? {}).filter(tool => tool.runId === run.id);
          if (run.status === "succeeded" && !tools.length && !run.summary) return null;
          const exposeFailure = (run.status === "failed" || run.status === "interrupted") && Boolean(run.summary);
          if (props.showRunHistory === false) return run.id === latestRunId && run.summary && (exposeFailure || run.status === "waiting_user")
            ? <p key={run.id} role={exposeFailure ? "alert" : "status"} className={exposeFailure ? "ga-run-error" : undefined}>{run.summary}</p> : null;
          return <details className="ga-resource ga-run" key={run.id} aria-label="任务进度" open={exposeFailure || undefined}><summary>{statuses[run.status]} · 任务记录</summary>
            {run.summary && <p className={exposeFailure ? "ga-run-error" : undefined}>{run.summary}</p>}{run.progress && <p>{run.progress.label} · {run.progress.current} / {run.progress.total}</p>}
          </details>;
        })}
        {props.showResourceList !== false && conversation.resources.length > 0 && <details className={props.resourceList?.className ?? "ga-artifacts"} open={props.resourceList?.open}>
          <summary>{props.resourceList?.title ?? "文件与产物"} · {conversation.resources.length}</summary>
          {conversation.resources.map((item, index) => <Fragment key={`${item.kind}:${item.resource.id}:${item.resource.revision}`}>{resource(item, index)}</Fragment>)}
        </details>}
      </>
    </section>
    {follow.paused && <button type="button" className="ga-latest" onClick={follow.resume}>回到最新消息</button>}
    {current && !props.hideStatusPulse && <ExecutionPulse running={current.running && !attachmentFailure} tone={attachmentFailure ? "error" : undefined} message={current.message} since={current.since}>
      {attachmentFailure ? <>
        <button type="button" disabled={attachmentRetry.busy} onClick={retryFailedAttachments}>{attachmentRetry.busy ? "正在重试…" : "重试附件"}</button>
        {current.onStop && <button type="button" disabled={current.stopping} onClick={current.onStop}>{current.stopping ? "正在停止" : "停止"}</button>}
      </> : props.executionControls !== "external" && (!interaction || !interaction.snapshot.running) && current.running && current.onStop && <button type="button" disabled={current.stopping} onClick={current.onStop}>{current.stopping ? "正在停止" : "停止"}</button>}
    </ExecutionPulse>}
    {attachmentRetry.error && <p className="ga-error" role="alert">{attachmentRetry.error}</p>}
    {!props.workTeamInMessages && workTeam}
    {/* 页面级任务操作（补拆/从头重拆/页面自己的主按钮）：独立成块、无快照也渲染，
        全站只有一个任务操作位。commandActionsOwned=页面自己出了 暂停/继续/重试 主按钮，
        快照里那三枚就不再重复渲染。 */}
    {props.reviewAction ? <ReviewActionCard action={props.reviewAction} busy={Boolean(current?.running || interaction?.busy)} compact extra={props.interactionExtra} />
      : props.interactionExtra && <div className="agent-interaction-extra">{props.interactionExtra}</div>}
    <AgentInteractionActions actions={actions} busy={interaction?.busy || (Boolean(current?.running) && !interaction?.snapshot.running)}
      reviewDisabled={confirmation ? confirmation.disabled : interaction?.reviewDisabled} viewDisabled={props.reviewDisabled} onView={interaction?.onView}
      scope={`${scope}:${interaction?.snapshot.target?.workflowId}:${interaction?.snapshot.target?.stepId}:${interaction?.snapshot.target?.version}`}
      onAction={(kind,feedback) => { if (kind === "confirm" && confirmation) confirmation.onConfirm(); else interaction?.onAction(kind,feedback); }} compact />
    <div className={`agent-interaction-input ${props.inputClassName ?? ""}`}>
      <>
        {conversation.error && <p className="ga-error" role="alert">{conversation.error} <button type="button" onClick={conversation.reconnect}>重新连接</button></p>}
        {(conversation.sessionId || !conversation.requiresSession) && <GeneralComposer {...props.composerOptions} key={conversation.scope} sessionId={conversation.composerSessionId === undefined ? conversation.sessionId : conversation.composerSessionId}
          context={[props.composerOptions?.context,workTeamComposerContext(teamSelection)].filter(Boolean).join("\n\n") || undefined}
          onAccepted={sessionId=>{setTeamDraft(null);props.composerOptions?.onAccepted?.(sessionId);}}
          binding={conversation.binding} initialSelection={conversation.selection} question={conversation.question} questionTarget={questionTarget}
          disabled={props.composerOptions?.disabled || Boolean(interaction?.busy)}
          execution={composerActivity} conversationState={conversation.state} resourceLabels={conversation.resourceLabels} onReady={conversation.ready} onControl={conversation.controlReady} onSent={conversation.sent}
        />}
      </>
    </div>
  </div>;
}
