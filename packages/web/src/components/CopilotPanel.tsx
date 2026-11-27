import { forwardRef, useImperativeHandle, useState, type ReactNode, type ComponentProps } from "react";
import { Sparkles } from "lucide-react";
import { AgentInteractionPanel } from "./agent/AgentInteractionPanel";
import type { AgentProgress } from "../lib/agent-progress";
import type { Summoned } from "../types/composer";
import { INHERIT_SCOPE_LABELS, novelSourceIds, type IntentInheritScope, type WorkbenchReviewAction } from "../lib/workbench-chat";
import type { IntentOption } from "../lib/intent-options";
import type { AgentConversationController } from "../hooks/use-agent-conversation";

export type { CopilotMessage } from "../lib/workbench-chat";

export interface CopilotPanelHandle { chooseIntentOption: (option: IntentOption) => Promise<boolean> }

interface CopilotProps {
  readonly conversation: AgentConversationController;
  readonly composerOptions?: Extract<ComponentProps<typeof AgentInteractionPanel>, { conversation: AgentConversationController }>["composerOptions"];
  readonly messageOptions?: ComponentProps<typeof AgentInteractionPanel>["messageOptions"];
  readonly reviewDisabled?: boolean; readonly onView?: () => void;
  readonly onSummonedChange?: (summoned: Summoned) => void;
  readonly onSourceCountChange?: (count: number) => void;
  readonly initialSummoned?: Summoned;
  readonly liveMessage?: string;
  readonly progress?: AgentProgress;
  readonly author: string;
  /** 面板标题；小说工作台沿用「六师随行」，单一助手的工作台传自己的名字。 */
  readonly title?: string;
  readonly hint: string;
  readonly quickActions: ReadonlyArray<string>;
  readonly taskActions?: ReactNode;
  readonly toolbarActions?: ReactNode;
  readonly taskDetails?: ReactNode;
  readonly headerActions?: ReactNode;
  readonly notice?: ReactNode;
  readonly reviewAction?: WorkbenchReviewAction;
  readonly onRewrite?: (text: string) => Promise<boolean>;
  /** 本书图谱 id：有了它就只列本书的智能体，没有则跨书全列。 */
  readonly graphId?: string;
  /** 推进方式（自动/逐步）——透传给 Composer 的模式 pill 与斜杠「模式」组。 */
  readonly autoRun?: boolean;
  readonly onAutoRunChange?: (on: boolean) => void;
  readonly autoRunDisabled?: boolean;
}

/** Domain actions/content remain here; the persisted conversation owns the only
 * message, draft, selection, menu, status, recovery and execution controls. */
const PersistedCopilotPanel = forwardRef<CopilotPanelHandle, CopilotProps & { conversation: AgentConversationController }>(function PersistedCopilotPanel(props, ref) {
  const [inheritScope, setInheritScope] = useState<IntentInheritScope>("full");
  const [sourceCount, setSourceCount] = useState(0);
  const { conversation, author, taskDetails, headerActions, taskActions, notice, hint, toolbarActions, onRewrite } = props;
  useImperativeHandle(ref, () => ({ chooseIntentOption: async option => {
    const text = conversation.input?.text.trim();
    return conversation.sendText(`我选择「${option.label}」：${option.text}${text ? `\n\n补充要求：\n${text}` : ""}`, { bookContext: { ...props.composerOptions?.bookContext, ...conversation.input?.bookContext, sessionKind: props.composerOptions?.bookContext?.sessionKind ?? "book-create", actionPayload: { ...props.composerOptions?.bookContext?.actionPayload, ...conversation.input?.bookContext?.actionPayload, selectingReferences: false, intentDraftMode: option.mode, intentInheritScope: inheritScope, intentOption: option.label } } }, true);
  } }), [conversation, inheritScope, props.composerOptions?.bookContext]);
  /* 本步快捷操作：按修改要求重写 + 页面注入的工具（刷新进度/拉支线…）。
     摆进「通过，继续」同一行（用户裁决 2026-10-20）——系统快捷操作区。 */
  const stepQuickActions = (onRewrite || toolbarActions) && <>{onRewrite && <button type="button" className="cop-qk" disabled={!!conversation.activity?.running || !conversation.input?.text.trim()}
    title="把你在下方输入框写的修改要求发给执笔师，重写当前这一步"
    onClick={() => void conversation.runDraftAction(onRewrite)}>按输入框要求重写本步</button>}{toolbarActions}</>;
  return <aside className="cop"><header className="cop-hd"><span className="cop-t"><Sparkles size={12} />{props.title ?? "六师随行"}</span>{headerActions}</header>
    {taskDetails}<AgentInteractionPanel conversation={conversation} messageOptions={props.messageOptions} sender={() => ({ name: author })} reviewDisabled={props.reviewDisabled} reviewAction={props.reviewAction} onView={props.onView} interactionExtra={stepQuickActions}
      messagesClassName="cop-bd" inputClassName="cop-in" beforeMessages={<>{notice}<div className="cop-hint">{hint}</div></>}
      composerOptions={{ ...props.composerOptions, graphId: props.graphId, profileSelection: true, initialSummoned: props.initialSummoned,
        onSummonedChange: summoned => { const count = novelSourceIds(summoned).length; setSourceCount(count); props.onSourceCountChange?.(count); props.onSummonedChange?.(summoned); },
        placeholder: props.composerOptions?.placeholder ?? `和${author}聊聊你的想法…`, autoRun: props.autoRun, onAutoRunChange: props.onAutoRunChange, autoRunDisabled: props.autoRunDisabled,
        banner: <>{props.composerOptions?.banner}{sourceCount > 0 && props.onSourceCountChange && <div className="cop-quick" role="group" aria-label="母本继承范围"><span className="cop-scope-label">继承范围</span>{(["full", "style-only"] as const).map(scope => <button type="button" key={scope} className="cop-qk" data-selected={inheritScope === scope} disabled={!!conversation.activity?.running} onClick={() => setInheritScope(scope)}>{INHERIT_SCOPE_LABELS[scope]}</button>)}</div>}{taskActions && <div className="cop-task-actions">{taskActions}</div>}{!taskActions && !props.reviewAction && !conversation.interaction?.snapshot.actions.length && props.quickActions.length > 0 && <div className="cop-quick">{props.quickActions.map(q => <button type="button" className="cop-qk" key={q} disabled={!!conversation.activity?.running} onClick={() => void conversation.sendText(q)}>{q}</button>)}</div>}
          {/* 快捷操作只留一个区域（用户裁决 2026-10-20）：有操作卡时 chips 已并入卡内
              （interactionExtra），无卡时才单独占一行兜底。用户输入只在输入框。 */}
          {!props.reviewAction && !conversation.interaction?.snapshot.actions.length && stepQuickActions && <div className="cop-quick" role="group" aria-label="本步快捷操作">{stepQuickActions}</div>}
        </>,
      }} />
  </aside>;
});
export const CopilotPanel = forwardRef<CopilotPanelHandle, CopilotProps>(function CopilotPanel(props, ref) {
  return <PersistedCopilotPanel {...props} ref={ref}/>;
});
