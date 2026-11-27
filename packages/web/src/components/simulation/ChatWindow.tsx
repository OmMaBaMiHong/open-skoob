/**
 * ChatWindow —— 中间的群聊窗口。
 *
 * 头部说清「这是哪一场、谁在场」；正文按轮次分隔（一轮 = 仿真推演的一个回合）；
 * 底部是导演输入区。新一轮进来时贴底滚动，用户往上翻时不抢滚动条。
 */
import { useMemo, useState, type ReactNode, type ComponentProps } from "react";
import { Loader2, MoreHorizontal, BookOpen, PanelLeft, PanelRight } from "lucide-react";
import { Link } from "react-router-dom";
import { GroupInfoPanel } from "./GroupInfoPanel";
import { ChatMessage } from "./ChatMessage";
import { TheaterInputControls } from "./ChatComposer";
import { AgentAvatar } from "./AgentAvatar";
import { useAgentConversation, type AgentConversationController } from "../../hooks/use-agent-conversation";
import { AgentInteractionPanel } from "../agent/AgentInteractionPanel";
import type { TheaterSession, TheaterMessage } from "../../lib/sim-theater";
import type { UserMode } from "../../types/simulation";
import { ModelErrorNotice } from "../ModelErrorNotice";
import { IconButton } from "../../components/ui/IconButton";
import { buttonClass } from "../ui/Button";

interface ChatWindowProps {
  readonly onView?: () => void;
  readonly conversation?: AgentConversationController;
  readonly composerOptions?: Extract<ComponentProps<typeof AgentInteractionPanel>, {conversation: AgentConversationController}>["composerOptions"];
  readonly messageOptions?: Extract<ComponentProps<typeof AgentInteractionPanel>, {conversation: AgentConversationController}>["messageOptions"];
  readonly beforeMessages?: ReactNode;
  readonly afterMessages?: ReactNode;
  readonly error?: string | null;
  readonly onDismissError?: () => void;
  readonly session: TheaterSession | null;
  readonly messages: ReadonlyArray<TheaterMessage>;
  readonly userMode: UserMode;
  readonly live: boolean;
  readonly sending: boolean;
  readonly loading: boolean;
  readonly bookId: string | null;
  /** 导演自己的化身（账号自带的创作智能体）。 */
  readonly me: { readonly id?: string; readonly name: string; readonly hue: number };
  readonly onModeChange: (mode: UserMode) => void;
  readonly onOpenProfile: (target: { kind: "agent"; name: string } | { kind: "user" }) => void;
  readonly onChat: (agentName: string) => void;
  /** 推进到下一章/下一轮。不给则不显示按钮。 */
  readonly onAdvance?: () => void;
  /** 投放剧情事件进仿真（只在自动群里显示开关）。 */
  /** 让自建群里的角色自己演一段。 */
  readonly advancing?: boolean;
  /**
   * 谁正在说、说到哪了（逐字流）。
   *
   * 单独一个 prop 而不是塞进 messages：它**不是消息**——刷新就没了，也不该
   * 参与去重、未读、分享。混进去的话，某天导出群聊记录就会带上半句话。
   */
  readonly typing?: { readonly name: string; readonly text: string } | null;
  /** 窄屏抽屉开关。不传就不显示按钮（宽屏两栏本来就并列）。 */
  readonly onToggleDrawer?: (which: "list" | "prod") => void;
}

export function ChatWindow({
  session, messages, userMode, live, sending, loading, bookId, me, onView, conversation, composerOptions, messageOptions, beforeMessages, afterMessages, error, onDismissError,
  onModeChange, onOpenProfile, onChat, onAdvance, advancing, typing, onToggleDrawer,
}: ChatWindowProps) {
  const [info, setInfo] = useState(false);

  const memberById = useMemo(() => {
    const map = new Map<string, TheaterSession["members"][number]>();
    for (const m of session?.members ?? []) map.set(m.id, m);
    return map;
  }, [session]);

  /*
   * 抽屉开关在**每一个分支**里都要有。
   *
   * 加载中、没有群聊这两条是早退分支，原来直接返回一块空白——窄屏上左右两栏
   * 是抽屉，没有这两个按钮用户就被困在空荡荡的中间一栏，连聊天列表都打不开，
   * 而「还没有群聊」恰恰是最需要去左边找入口的时候。
   */
  const drawerButtons = onToggleDrawer ? (
    <>
      {/* sim-drawer-btn 是响应式显隐钩子（默认 display:none，窄屏 .sim-chat-head 内显示），
          不是外观类，必须保留；原 sim-drawer-left/right 在样式表里无定义，属死类，删除。 */}
      <IconButton
        size="sm"
        variant="secondary"
        className={`sim-drawer-btn`}
        onClick={() => onToggleDrawer("list")}
        aria-label="聊天列表"
        title="聊天列表"
      >
        <PanelLeft size={16} />
      </IconButton>
      <IconButton
        size="sm"
        variant="secondary"
        className={`sim-drawer-btn`}
        onClick={() => onToggleDrawer("prod")}
        aria-label="产出面板"
        title="产出面板"
      >
        <PanelRight size={16} />
      </IconButton>
    </>
  ) : null;

  if (loading) {
    return (
      <section className="sim-chat">
        <header className="sim-chat-head sim-chat-head-bare">{drawerButtons}</header>
        <div className="sim-chat-blank"><Loader2 size={16} className="spin" /> 正在读取推演记录…</div>
      </section>
    );
  }

  if (!session) {
    return (
      <section className="sim-chat">
        <header className="sim-chat-head sim-chat-head-bare">{drawerButtons}</header>
        <div className="sim-chat-blank">
          <p>还没有可看的群聊。</p>
          <p className="sim-dim">这本书跑起仿真后，每推演一场会自动建一个群；也可以在左侧「角色」页签里拉人开一场。</p>
        </div>
      </section>
    );
  }

  return (
    <section className="sim-chat">
      <header className="sim-chat-head">
        {/*
          窄屏上左右两栏是抽屉，这两个按钮是唯一入口（宽屏 display:none）。
          原来窄屏上左栏照旧占 280px，中间只剩 166px，发送按钮被挤出屏幕。
        */}
        {onToggleDrawer && (
          <IconButton
            size="sm"
            variant="secondary"
            className={`sim-drawer-btn`}
            onClick={() => onToggleDrawer("list")}
            aria-label="聊天列表"
            title="聊天列表"
          >
            <PanelLeft size={16} />
          </IconButton>
        )}
        <div className="sim-chat-title">
          <h2>{session.name}</h2>
          {live && <span className="sim-chat-live"><i />推演中</span>}
        </div>
        <div className="sim-chat-right">
          {/*
            这一场演的是第几章，就直接跳到那一章的正文。
            没有这个入口时，用户要从剧场退出去、进作品库、找到书、切到正文
            tab、再翻到那一章——五步只为对照刚才演的内容。
          */}
          {bookId && session.chapter !== null && (
            <Link
              className={buttonClass({ variant: "ghost", size: "sm" }) + " sim-chat-text-btn"}
              to={`/library/${encodeURIComponent(bookId)}?tab=chapters&chapter=${session.chapter}`}
              title={`查看第 ${session.chapter} 章正文`}
            >
              <BookOpen size={13} /> 查看正文
            </Link>
          )}
          <div className="sim-chat-members">
            {session.members.slice(0, 8).map((m) => (
              <button
                key={m.id}
                type="button"
                className="sim-chat-face"
                onClick={() => onOpenProfile({ kind: "agent", name: m.id })}
                title={`${m.fullName}${m.speeches ? `｜本场 ${m.speeches} 次发言` : ""}｜点开看档案`}
              >
                <AgentAvatar name={m.name} hue={m.hue} agentType={m.agentType} size="sm" status={m.status} />
              </button>
            ))}
            {session.members.length > 8 && <span className="sim-chat-more">+{session.members.length - 8}</span>}
          </div>
          {/* sim-chat-more-btn 是纯外观类（透明底 + 悬停 panel2），统一 IconButton 的
              ghost/xs 就是这个规格，类删除。 */}
          <IconButton
            size="xs"
            onClick={() => setInfo(true)}
            title="群信息 · 成员 · 分享"
          >
            <MoreHorizontal size={16} />
          </IconButton>
          {onToggleDrawer && (
            <IconButton
              size="sm"
              variant="secondary"
              className={`sim-drawer-btn`}
              onClick={() => onToggleDrawer("prod")}
              aria-label="产出面板"
              title="产出面板"
            >
              <PanelRight size={16} />
            </IconButton>
          )}
        </div>
      </header>

      {conversation ? <AgentInteractionPanel conversation={conversation} onView={onView} composerOptions={composerOptions} messageOptions={{ ...messageOptions, onOpenProfile, memberFor: id => memberById.get(id) }} beforeMessages={beforeMessages} afterMessages={afterMessages} messagesClassName="sim-chat-body" />
        : bookId && session.kind !== "masters" ? <TheaterConversation key={session.id} session={session} bookId={bookId} userMode={userMode} onModeChange={onModeChange} onOpenProfile={onOpenProfile}
          beforeMessages={beforeMessages} afterMessages={afterMessages} onAdvance={onAdvance} advancing={advancing} /> : <p role="status">正在连接会话…</p>}

      {info && (
        <GroupInfoPanel
          session={session}
          messages={messages}
          bookId={bookId}
          onClose={() => setInfo(false)}
          onOpenProfile={(name) => onOpenProfile({ kind: "agent", name })}
          onChat={onChat}
        />
      )}
    </section>
  );
}

function TheaterConversation({ session, bookId, userMode, onModeChange, onOpenProfile, beforeMessages, afterMessages, onAdvance, advancing }: Pick<ChatWindowProps, "userMode" | "onModeChange" | "onOpenProfile" | "beforeMessages" | "afterMessages" | "onAdvance" | "advancing"> & {session: TheaterSession; bookId: string}) {
  const conversation = useAgentConversation({ session: { kind: "theater", bookId, sessionUid: session.id, revision: session.lastSeq } });
  const [eventMode, setEventMode] = useState(false);
  const text = conversation.input?.text ?? "", running = !!conversation.activity?.running;
  const members = session.members, payload = { bookId, sessionUid: session.id, memberNames: members.map(member => member.id), groupName: session.name, userMode,
    mentions: members.filter(member => text.includes(`@${member.name}`) || text.includes(`@${member.id}`)).map(member => member.id) };
  const isRound = session.kind === "round";
  return <AgentInteractionPanel conversation={conversation} beforeMessages={beforeMessages} afterMessages={afterMessages} messagesClassName="sim-chat-body"
    messageOptions={{ onOpenProfile, memberFor: id => members.find(member => member.id === id) }}
    composerOptions={{ tools: false, disabled: userMode === "observe", theater: {...payload, action: eventMode && isRound ? "director_event" : isRound ? "discuss" : "reply"},
      placeholder: userMode === "observe" ? "围观中 —— 切到「参与」或「引导」才能发言" : eventMode && isRound ? "写一个剧情事件（如：城门突然失守）…" : isRound ? userMode === "guide" ? "以导演身份下指令，直接影响后续生成…" : "说一句，作为建议进入后续推演与生成…" : "说点什么，在场的角色会按人设回你…",
      banner: <TheaterInputControls userMode={userMode} onModeChange={onModeChange} members={members} text={text} sending={running}
        eventMode={eventMode} onEventModeChange={setEventMode} onEvent={isRound} onMention={name => {
          const draft = conversation.input;
          if (!draft || draft.phase !== "idle" || running) return;
          // Use the existing controller's draft rather than a separate text state.
          conversation.changeText(`${draft.text}${draft.text ? " " : ""}@${name} `);
        }} onAutoplay={session.kind === "custom" && members.length >= 2 ? goal => conversation.sendText(goal, {theater: {...payload, action: "autoplay"}}) : undefined}
        onAdvance={isRound ? onAdvance : undefined} advancing={advancing} advanceLabel={session.stage === "chapter_write" ? "下一章" : "下一轮"}/>,
    }}/>
}
