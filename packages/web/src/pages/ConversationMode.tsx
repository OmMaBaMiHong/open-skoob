import { CoCreateDialog } from "../components/CoCreateDialog";
import { WritersRoomPanel } from "../components/WritersRoomPanel";
import { readModelChoice, modelChoiceParams, chatRequestParams } from "../lib/model-choice";
import { humanizeLoopError, loopErrorReason } from "../lib/loop-error";
import { ModelErrorNotice } from "../components/ModelErrorNotice";
import { AgentActivity } from "../components/AgentActivity";
import { BookTitleField } from "../components/BookTitleField";
import { EMPTY_PROGRESS, reduceAgentProgress, withWorkflowProgress } from "../lib/agent-progress";
/** Theatre layout and domain assets. Conversation state, input, history,
 * execution and review use the same agent interaction controller as the workbench. */
import { useState, useRef, useEffect, useCallback } from "react";
import {
  Sparkles, CheckCircle2,
  RotateCcw, Loader2, Crown, X,
} from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { EMPTY_SUMMON, type Summoned, type PendingFile } from "../types/composer";
import { useAgentConversation, type AgentConversationReviewTarget } from "../hooks/use-agent-conversation";
import { adoptGeneralSession } from "../lib/general-agent-api";
import { workflowIsBusy } from "../lib/creation-activity";
import { useComposerData } from "../hooks/use-composer-data";
import { ChatToolExecutions } from "../components/ChatToolExecutions";
import { readAuth } from "../lib/auth-storage";
import { toolsFrom, reduceCopilotEvent } from "../lib/workbench-chat";
import type { TheaterMessage, TheaterSession } from "../lib/sim-theater";
import { Composer } from "../components/Composer";
import { workbenchMessageParams, type WorkbenchMessageInput, type WorkbenchReviewAction } from "../lib/workbench-chat";
import { ReviewActionCard } from "../components/ReviewActionCard";
import { isPromptRef, type PromptRef } from "../lib/prompt-library";
import { AGENT_PERSONAS, SIX_AGENTS, type AgentRole } from "../types/agents";
import { ChatList, MASTERS_CHAT_ID } from "../components/simulation/ChatList";
import { TheaterPipeline } from "../components/simulation/TheaterPipeline";
import { ProductionPanel } from "../components/simulation/ProductionPanel";
import { ChatWindow } from "../components/simulation/ChatWindow";
import { CreateGroupDialog } from "../components/simulation/CreateGroupDialog";
import { ChoicePointPanel } from "../components/simulation/ChoicePointPanel";
import { AgentProfileModal, type ProfileTarget } from "../components/simulation/AgentProfileModal";
import { PortraitProvider } from "../components/simulation/PortraitContext";
import { useSimulationTheater } from "../hooks/use-simulation-theater";
import { stageLabel, hueOf } from "../lib/sim-theater";
import { Button, buttonClass } from "../components/ui/Button";
import {
  CREATION_STEP_LABELS_ZH,
  CREATION_STEP_INPUTS, stepTypeOf, chapterNumberOf,
  type CreationLoopStepType,
} from "../types/creation-loop";
import {
  callAgent, fetchSession, abortSession, resumeLoop,
  confirmCreateBook, ApiError, fetchBooks, reviewLoopStep,
  fetchAutoRun, setAutoRun as saveAutoRun,
  type AgentEvent, type SessionKind,
  type ToolExecution, type CreateBookPayload, type CapabilityRef,
  fetchUserAgent, type UserAgentCard, writeNextChapter,
} from "../lib/api";
import { restoreTemplateResourceCapabilities } from "../lib/template-resource-capabilities";

/* ── Props ── */
interface ConversationModeProps {
  readonly sessionId: string;
  readonly bookId?: string | null;
  /** 会话类型：新书用 book-create，已有书用 book */
  readonly sessionKind?: SessionKind;
  /** 创作引擎（fast / simulate），确认建书时透传给后端。 */
  readonly strategy?: "fast" | "simulate";
  /** 建书成功后回调（拿到 bookId 才能查六步进度）。 */
  readonly onBookCreated?: (bookId: string, caps: Summoned["caps"]) => void;
  /** 从创作首页带过来的开场指令，会在会话就绪后自动发出一次 */
  readonly initialInstruction?: string | null;
  readonly initialInput?: WorkbenchMessageInput;
  /** 首页带过来的编队与附件（在那儿选的要接着生效，不能跳转就丢）。 */
  readonly initialSkillIds?: ReadonlyArray<string>;
  readonly initialAgentNames?: ReadonlyArray<string>;
  readonly initialAgents?: Summoned["agents"];
  /** 首页选中的能力引用（流派/模板 chip）——capabilityRefs 通道，进系统提示词。 */
  readonly initialCaps?: ReadonlyArray<CapabilityRef & { label?: string }>;
  readonly initialAttachments?: ReadonlyArray<{ id: string; filename: string; mediaType: string; dataUrl: string }>;
  readonly onStepAdvance?: (nextStep: string) => void;
}

/** 建书意图卡（后端 propose_action 工具产出）。 */
interface ActionCard {
  readonly kind: "create_book";
  readonly title: string;
  readonly summary: string;
  readonly instruction: string;
  readonly createBook: CreateBookPayload;
  readonly promptRefs?: ReadonlyArray<PromptRef>;
}

/* ══════════════════════════════════════════════════════════════════ */
export function ConversationMode({
  sessionId,
  bookId,
  sessionKind,
  strategy,
  initialInstruction,
  initialInput,
  initialSkillIds,
  initialAgentNames,
  initialAgents,
  initialCaps,
  initialAttachments,
  onStepAdvance,
  onBookCreated,
}: ConversationModeProps) {
  const kind: SessionKind = sessionKind ?? (bookId ? "book" : "book-create");
  const [reviewTarget, setReviewTarget] = useState<AgentConversationReviewTarget | null>(null);
  const [reviewRequest, setReviewRequest] = useState(0);
  const [domainNotice, setDomainNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  /**
   * 当前打开的是哪一条聊天。
   *
   * `MASTERS_CHAT_ID` = 六师群（创作编排）；其余是仿真剧场的群/私聊 id。
   * 默认落在六师群：没有书的时候它是唯一能聊的，有书的时候它也是推进创作的地方。
   */
  const [activeChat, setActiveChat] = useState<string>(MASTERS_CHAT_ID);
  const [creatingGroup, setCreatingGroup] = useState(false);
  /**
   * 窄屏上开着哪一侧的抽屉（宽屏无效，两栏本来就并列）。
   *
   * 一次只开一个：小屏上同时压两块浮层，中间的聊天就被挤没了。
   */
  const [chatDrawer, setChatDrawer] = useState<"list" | "prod" | null>(null);
  /** 点头像打开的档案（角色画像 / 我自己的智能体）。 */
  const [profile, setProfile] = useState<ProfileTarget | null>(null);
  /**
   * 用户自己的创作智能体（账号自带的化身，可参与任何一本书）。
   * 没登录时为 null —— 头像仍然给一个默认的，不拦着聊天。
   */
  const [userAgent, setUserAgent] = useState<UserAgentCard | null>(null);
  /** 后端正在思考 / 调工具的提示。 */
  const [progress, setProgress] = useState(EMPTY_PROGRESS);
  /** 确认卡进行中（建书是重操作，防重复点）。 */
  const [confirming, setConfirming] = useState(false);
  /** 审阅门「通过」进行中（防重复点，与工作台同一个确认动作）。 */
  /* ── 推进方式（自动/逐步）：与工作台同一份按书偏好，输入框 pill 是它的第二入口 ── */
  const eventHandlerRef = useRef<(event: AgentEvent) => void>(() => undefined);
  const theater = useSimulationTheater(bookId ?? "", sessionId, event => eventHandlerRef.current(event), userAgent);
  const { snapshot, loopId, bookStrategy, loopChecked, refreshLoop } = theater;
  // 全自动不设会员门（用户裁决 2026-10-20）：工作台与剧场同轨，人人可开。
  const [autoRun, setAutoRun] = useState(false);
  const [autoRunBusy, setAutoRunBusy] = useState(false);
  useEffect(() => {
    if (!bookId) return;
    let live = true;
    void fetchAutoRun(bookId).then((on) => { if (live) setAutoRun(on); }).catch(() => undefined);
    return () => { live = false; };
  }, [bookId]);
  const changeAutoRun = useCallback(async (on: boolean) => {
    if (!bookId || autoRunBusy) return;
    // 先落到界面上：开关等一个网络往返才动会让人以为没点上（与工作台同口径）。
    setAutoRun(on);
    setAutoRunBusy(true);
    try {
      const res = await saveAutoRun({ bookId, autoRun: on, ...(loopId ? { loopId } : {}) });
      setAutoRun(res.autoRun);
    } catch {
      setAutoRun(!on);   // 存不上就退回去，别让界面显示一个并不生效的状态
    } finally {
      setAutoRunBusy(false);
    }
  }, [bookId, autoRunBusy, loopId]);
  /** 后端 403 MEMBER_REQUIRED 的提示（带去承接页的入口）。 */
  const [memberGate, setMemberGate] = useState<string | null>(null);
  /* ── 专家团编队 ── */
  const [summoned, setSummoned] = useState<Summoned>(() => initialInput?.summoned ?? ({ ...EMPTY_SUMMON, agents: initialAgents ?? [], skills: (initialSkillIds ?? []).map(id => ({id, name:id})), caps: (initialCaps ?? []).map(ref => ({ref, label:ref.label ?? ref.id})) }));
  const currentCaps = useRef(summoned.caps);
  currentCaps.current = summoned.caps;
  /** 待发送附件：图片走视觉，TXT 落盘供拆书工具按文件名读取。 */
  const [files, setFiles] = useState<ReadonlyArray<PendingFile>>([]);

  const nav = useNavigate();
  /**
   * 仿真剧场的数据（群聊 / 角色 / 导演发言）。
   *
   * bookId 为空时它整体空转（没有书就没有仿真），左栏只剩六师群——
   * 这正是「先聊出一本书」的入口状态。
   */
  const [coCreating, setCoCreating] = useState(false);

  useEffect(() => {
    void fetchUserAgent().then(setUserAgent).catch(() => undefined);
  }, []);

  /** 导演在聊天里的身份：有账号化身就用它，没有就默认「我」。 */
  const me = {
    id: readAuth()?.userId,
    name: userAgent?.name ?? "我",
    hue: hueOf(userAgent?.username ?? "me"),
  };
  const composer = useComposerData({ ...(bookId ? { graphId: bookId } : {}), preserveExplicitModel: true, skillDomain: "novel", lazyAgents: !initialAgentNames?.length || Boolean(initialAgents?.length || initialInput?.summoned.agents.length) });
  const { skills, genres, templates, llm } = composer;
  useEffect(() => {
    if (initialCaps?.some(cap => cap.kind === "genre")) composer.loadDirectory("genres");
    if (initialCaps?.some(cap => cap.kind === "template")) composer.loadDirectory("templates");
  }, [initialCaps, composer.loadDirectory]);
  useEffect(() => { if (initialSkillIds?.length) composer.loadDirectory("skills"); }, [initialSkillIds, composer.loadDirectory]);
  const castAgents = composer.agents;
  /**
   * 首页带过来的编队与附件 → 恢复进本页。
   *
   * 在首页 `/` 选了技能、`@` 召唤了专家、扔了一本小说进来，跳到这里必须还在，
   * 否则用户以为选中了、实际一个都没生效。按 id/name 从已加载列表里还原对象。
   */
  useEffect(() => {
    if (!initialSkillIds?.length) return;
    setSummoned((prev) => {
      const have = new Set(prev.skills.map((s) => s.id));
      const add = initialSkillIds.filter(id => !have.has(id)).map(id => skills.find(s => s.id === id) ?? { id, name: id });
      return add.length === 0 ? prev : { ...prev, skills: [...prev.skills, ...add] };
    });
  }, [initialSkillIds, skills]);

  useEffect(() => {
    if (!initialAttachments?.length) return;
    setFiles(initialAttachments.map((a) => ({
      ...a,
      size: 0,
      // 首页已按同样口径判过；这里只做展示与转发，重算没有意义。
      deconstructable: !a.mediaType.startsWith("image/"),
    })));
  }, [initialAttachments]);

  useEffect(() => {
    if (!initialAgentNames?.length || castAgents.length === 0) return;
    setSummoned((prev) => {
      const have = new Set(prev.agents.map((a) => a.name));
      const add = castAgents.filter((a) => initialAgentNames.includes(a.name) && !have.has(a.name));
      return add.length === 0 ? prev : { ...prev, agents: [...prev.agents, ...add] };
    });
  }, [initialAgentNames, castAgents]);

  /*
   * 首页选中的能力引用 → 还原进编队条。
   *
   * 这条断了很久：CreateHomePage 把 summonedCaps 放进了 route state，
   * ConversationRoute 却没往下传——「带着退婚流起新书」进对话后流派就丢了。
   * Legacy 流派/模板等目录数据未加载时延后还原；模板资源和 prompt ref 自带 label，直接恢复。
   */
  useEffect(() => {
    if (!initialCaps?.length) return;
    setSummoned((prev) => {
      const restored = restoreTemplateResourceCapabilities(initialCaps, prev.caps);
      return restored.length === 0 ? prev : { ...prev, caps: [...prev.caps, ...restored] };
    });
  }, [initialCaps]);

  useEffect(() => {
    if (!initialCaps?.length) return;
    const legacyCaps = initialCaps.filter(cap => cap.kind !== "template-resource");
    const needsLegacyCatalog = legacyCaps.some(cap => !isPromptRef(cap));
    const legacyCatalogReady = genres.length > 0 || templates.length > 0;
    const capsToRestore = needsLegacyCatalog && !legacyCatalogReady
      ? legacyCaps.filter(isPromptRef)
      : legacyCaps;
    if (!capsToRestore.length) return;
    setSummoned((prev) => {
      const have = new Set(prev.caps.map((c) => `${c.ref.kind}:${c.ref.id}`));
      const add = capsToRestore
        .filter((c) => !have.has(`${c.kind}:${c.id}`))
        .map((c) => {
          const capabilityLabel = (c as CapabilityRef & { label?: string }).label;
          if (isPromptRef(c)) return { ref: { kind: c.kind, id: c.id }, label: capabilityLabel ?? c.id };
          if (c.kind === "genre") {
            const g = genres.find((x) => x.id === c.id);
            return { ref: { kind: "genre" as const, id: c.id }, label: capabilityLabel ?? g?.name ?? c.id };
          }
          if (c.kind === "template") {
            const t = templates.find((x) => x.id === c.id);
            return { ref: { kind: "template" as const, id: c.id }, label: capabilityLabel ?? (t ? (t.zhName || t.name) : c.id) };
          }
          return { ref: { kind: c.kind, id: c.id } as CapabilityRef, label: capabilityLabel ?? c.id };
        });
      return add.length === 0 ? prev : { ...prev, caps: [...prev.caps, ...add] };
    });
  }, [initialCaps, genres, templates]);
  const [confirmedBook, setConfirmedBook] = useState(Boolean(bookId));
  useEffect(() => { setConfirmedBook(Boolean(bookId)); }, [bookId]);
  const conversation = useAgentConversation({ session: bookId ? {kind:"binding", binding:{kind:"book", id:bookId}, preferredSessionId:sessionId} : {kind:"legacy",sessionId},
    interactionKey: snapshot?.version, reviewTarget, onProgress: () => { void refreshLoop().catch(() => undefined); },
    activity: {running: workflowIsBusy(snapshot?.status), message: snapshot?.currentStepId ? `正在执行${CREATION_STEP_LABELS_ZH[stepTypeOf(snapshot.currentStepId) as CreationLoopStepType] ?? snapshot.currentStepId}` : ""},
    operationActivity: {running: confirming, message:"正在确认建书"},
  });
  const isBusy = !!conversation.activity?.running;
  const loopFailed = snapshot?.status === "failed";
  const handleRetry = async () => { setErrorMsg(null); if (loopFailed) await conversation.action("retry"); else conversation.reconnect(); };
  eventHandlerRef.current = event => {
    const data = (event.data ?? {}) as {bookId?:string;sessionId?:string;stepId?:string};
    if (data.bookId && data.bookId !== bookId || data.sessionId && data.sessionId !== sessionId) return;
    if (event.type === "stream:resync" || event.type === "session:message") void conversation.refresh();
    if (event.type === "creation-loop:reviewed") {
      void refreshLoop().catch(() => undefined); const type = data.stepId ? stepTypeOf(data.stepId) : null;
      if (type && type !== "anchor") onStepAdvance?.(type);
    }
  };
  // ── 确认建书意图卡 ──
  const handleConfirmCard = async (card: ActionCard, title: string) => {
    if (confirming) return;
    setConfirming(true);
    setErrorMsg(null);
    setProgress({ items: [], active: true });
    try {
      const res = await confirmCreateBook({
        sessionId,
        instruction: card.instruction,
        // 三选一：用户选中的书名覆盖卡片默认值
        createBook: { ...card.createBook, title },
        // 没带 strategy 时兜 fast：不能让 LLM 把非会员默默升到 simulate 再撞 403
        creationStrategy: bookStrategy ?? strategy ?? "fast",
        // 这一页是剧场（路由名 /conversation 是历史名）——书按剧场记。
        creationMode: "conversation",
        promptRefs: card.promptRefs,
        ...chatRequestParams(),
      });
      if (res.error) {
        setProgress(previous => reduceAgentProgress(previous, { type: "agent:error", data: { sessionId } }, sessionId));
        setErrorMsg(res.error.message || "建书失败");
        return;
      }
      // 建书异步：activeBookId 可能还没填上，用书名兜底找回（见 IntentDraftStage 注释）
      let newBookId = res.creationLoop?.bookId ?? res.session?.activeBookId ?? null;
      if (!newBookId) {
        for (let i = 0; i < 12 && !newBookId; i += 1) {
          const books = await fetchBooks().catch(() => []);
          newBookId = books.find((b) => b.resourceOrigin !== "cloud" && (b.title === title || b.id === title))?.id ?? null;
          if (!newBookId) await new Promise((r) => setTimeout(r, 1500));
        }
      }
      setDomainNotice(res.response?.trim() || `《${title}》已开始铸造，正在进入六步编排。`);
      setProgress(previous => reduceAgentProgress(previous, { type: "agent:complete", data: { sessionId } }, sessionId));
      // 建好书后切到该书的会话路由，六步进度才有 bookId 可查
      if (newBookId) setConfirmedBook(true);
      if (newBookId) onBookCreated?.(newBookId, currentCaps.current);
    } catch (err) {
      // 会员锁：给一条能点的路，而不是只丢一句 403
      if (err instanceof ApiError && (err.code === "MEMBER_REQUIRED" || err.status === 403)) {
        setMemberGate(err.message || "该操作需要会员");
        setErrorMsg(null);
      } else {
        setErrorMsg(err instanceof Error ? err.message : "建书失败");
      }
      setProgress(previous => reduceAgentProgress(previous, { type: "agent:error", data: { sessionId } }, sessionId));
    } finally {
      setConfirming(false);
    }
  };

  // Domain artifacts and chapter navigation stay with the existing theatre.
  const currentType = snapshot?.currentStepId ? stepTypeOf(snapshot.currentStepId) : null;
  const focusType: CreationLoopStepType =
    currentType && currentType !== "anchor" ? currentType : "intent";
  const chapterNo = snapshot?.currentStepId ? chapterNumberOf(snapshot.currentStepId) : null;
  /** 旧作品可能没有绑定分步编排；新作品的两种策略都有 loop。 */
  const noOrchestration = Boolean(bookId) && loopChecked && !loopId;

  const lastMasterLine = (() => {
    const last = conversation.state?.messages.filter(message => message.parts.some(part => part.type === "text" && part.text.trim())).at(-1);
    const content = last?.parts.flatMap(part => part.type === "text" ? [part.text] : []).join(" ");
    return content ? `${last?.sender?.name ?? (last?.role === "user" ? "我" : "六师协调者")}：${content}` : bookId ? `当前步：${CREATION_STEP_LABELS_ZH[focusType]}` : "";
  })();

  /** 点左栏：六师群走本组件自己的对话流，其余交给剧场。 */
  const selectChat = useCallback((id: string) => {
    setActiveChat(id);
    if (id === MASTERS_CHAT_ID) return;
    theater.selectSession(id);
    // 自己拉的群 / 私聊里「围观」没有意义——是你把人叫来的，直接就能说话。
    // 自动群保持围观：那一场是推演出来的，默认不该让人以为可以随手改。
    const s = theater.sessions.find((x) => x.id === id);
    if (s && s.kind !== "round") theater.setUserMode((m) => (m === "observe" ? "participate" : m));
  }, [theater]);

  /*
   * 推进到下一章。
   *
   * 后端是发射后不管的（写作进度走 SSE），所以这里只负责「开工」并给一句
   * 回执——按钮转圈到请求返回为止，而不是等整章写完：那要好几分钟，转那么久
   * 会让人以为卡死了。真正的进度由 write:* 事件驱动界面。
   */
  const [advancing, setAdvancing] = useState(false);
  const advanceChapter = useCallback(() => {
    if (!bookId || advancing) return;
    setAdvancing(true);
    void writeNextChapter(bookId)
      .then((r) => { setAdvanceNote(r.message); })
      .catch((e: unknown) => { setAdvanceNote(e instanceof Error ? e.message : "启动失败"); })
      .finally(() => {
        setAdvancing(false);
        window.setTimeout(() => setAdvanceNote(null), 4000);
      });
  }, [bookId, advancing]);
  const [advanceNote, setAdvanceNote] = useState<string | null>(null);

  const openDirect = useCallback((agentName: string) => {
    const session = theater.openDirectSession(agentName);
    if (session) setActiveChat(session.id);
  }, [theater]);

  const createGroup = useCallback((names: ReadonlyArray<string>, title?: string) => {
    const session = theater.createGroupSession(names, title);
    if (session) setActiveChat(session.id);
  }, [theater]);

  // 建群缺省名预览：跟着当前模拟的章节/步骤走。
  const groupNamePreview = theater.simState.currentChapter !== null
    ? `第 ${theater.simState.currentChapter} 章 · 加演`
    : `${stageLabel(theater.simState.currentStep ?? "outline")} · 加演`;

  useEffect(() => {
    if (activeChat !== MASTERS_CHAT_ID && theater.activeSessionId) setActiveChat(theater.activeSessionId);
  }, [theater.activeSessionId]);

  const onMasters = activeChat === MASTERS_CHAT_ID;

  /** 点头像 → 档案。角色画像从名册里查（查不到就显示「画像待生成」）。 */
  const openProfile = useCallback((t: { kind: "agent"; name: string } | { kind: "user" }) => {
    if (t.kind === "user") { setProfile({ kind: "user", card: userAgent }); return; }
    const master = SIX_AGENTS.find(a => a.role === t.name || a.backendAgent === t.name || a.name === t.name);
    if (master) {
      setProfile({ kind: "agent", name: master.name, profile: { name: master.name, graphId: "", tier: "", agentType: master.backendAgent, plotWeight: 0, flowTags: [], persona: master.personality, bio: master.responsibility, appearance: "", goal: "", conflict: "", abilities: "", relationships: "", growth: "", behavior: master.speakingStyle } });
      return;
    }
    const hit = theater.roster.agents.find((a) => a.name === t.name)
      ?? theater.roster.agents.find((a) => a.name.split(/[:：]/)[0]?.trim() === t.name);
    setProfile({ kind: "agent", name: t.name, profile: hit ?? null });
  }, [userAgent, theater.roster.agents]);

  const masterMessages: TheaterMessage[] = (conversation.state?.messages ?? []).map(message => ({id:message.messageId, sessionId:MASTERS_CHAT_ID,
    senderId:message.sender?.id ?? (message.role === "user" ? me.id ?? "user" : "coordinator"), senderName:message.sender?.name ?? (message.role === "user" ? me.name : "六师协调者"),
    kind:message.presentation?.kind ?? (message.role === "user" ? "user" : "agent"), content:message.parts.flatMap(part=>part.type === "text" ? [part.text] : []).join("\n"), action:message.presentation?.action ?? "", round:message.presentation?.round ?? -1, ts:message.presentation?.timestamp ?? 0}));
  const mastersSession: TheaterSession = {
    id: `masters:${sessionId}`, kind: "masters", name: "六师 · 创作编排", stage: focusType, chapter: chapterNo, rounds: 0,
    members: SIX_AGENTS.map(a => ({ id: a.role, name: a.name, fullName: a.name, hue: hueOf(a.role), agentType: a.backendAgent, plotWeight: 0,
      speeches: masterMessages.filter(m => m.senderId === a.role || m.senderId === a.backendAgent || m.senderName === a.name).length, status: "online", bio: a.responsibility })),
    messages: masterMessages, lastMessage: lastMasterLine, unread: 0, lastSeq: 0, startedAt: 0, updatedAt: masterMessages.at(-1)?.ts ?? 0,
  };

  return (
    /*
     * 画像索引罩住整个剧场：头像组件自己按名字查，聊天列表、消息气泡、
     * 群成员不用各自多背一个字段——漏掉一处就是同一个人两张脸。
     */
    <PortraitProvider agents={theater.roster.agents}>
    {/*
      窄屏上左右两栏变抽屉（见 global.css 里 .chat-shell 那段）。

      原来左栏固定 280px 不收缩、右栏也在，390px 的屏上中间只剩 166px——
      发送按钮被挤到 x=433，屏幕外，消息根本发不出去。一次只开一个：
      同时压两块浮层，中间的聊天就没了。
    */}
    <div
      className="chat-shell"
      data-drawer={chatDrawer ?? "none"}
      onClick={(e) => {
        // 遮罩是 .chat-shell 的伪元素，命中时 target 就是它自己。
        if (chatDrawer && e.target === e.currentTarget) setChatDrawer(null);
      }}
    >
      {/* ── 左：聊天列表 ── */}
      <ChatList
        mastersSubtitle={lastMasterLine}
        mastersBusy={isBusy}
        simState={theater.simState}
        sessions={theater.sessions}
        activeId={activeChat}
        liveSessionId={theater.liveSessionId}
        agents={theater.roster.agents}
        extraNames={theater.roster.extras}
        onSelect={selectChat}
        onOpenDirect={openDirect}
        onCreateGroup={() => setCreatingGroup(true)}
        {...(bookId ? { onOpenCoCreate: () => setCoCreating(true) } : {})}
        spectators={theater.spectators}
      />

      <div className="chat-center">
        {!onMasters && <TheaterPipeline snapshot={snapshot} sim={theater.simState} />}
        <ChatWindow
          session={onMasters ? mastersSession : theater.activeSession}
          messages={onMasters ? masterMessages : theater.activeMessages}
          userMode={onMasters ? "participate" : theater.userMode}
          live={onMasters ? isBusy : theater.activeSession?.id === theater.liveSessionId}
          sending={onMasters ? isBusy : theater.sending}
          loading={!onMasters && theater.loading}
          bookId={bookId ?? null} me={me}
          onModeChange={theater.setUserMode} onOpenProfile={openProfile} onChat={openDirect}
          {...(!onMasters && bookId ? { onAdvance: advanceChapter } : {})}
          advancing={advancing}
          typing={null}
          onToggleDrawer={which => setChatDrawer(d => d === which ? null : which)}
          error={theater.error} onDismissError={theater.clearError}
          {...(onMasters ? {
            conversation,
            onView: () => { setChatDrawer("prod"); setReviewRequest(value => value + 1); },
            beforeMessages: <div className="conv-hint"><Sparkles size={12}/><span>{CREATION_STEP_INPUTS[focusType]}</span></div>,
            afterMessages: <>{domainNotice && <p role="status">{domainNotice}</p>}{memberGate && <div className="conv-gate"><Crown size={14}/><span>{memberGate}</span><Link to="/pricing?from=member_required">查看套餐</Link><button onClick={() => setMemberGate(null)}><X size={13}/></button></div>}{errorMsg && <ModelErrorNotice error={errorMsg}><button onClick={() => void handleRetry()}>重新连接</button></ModelErrorNotice>}</>,
            messageOptions: { toolContent: {
              expand: (tool: {name:string}) => tool.name === "propose_action",
              render: (receipt: import("../lib/general-agent-contracts").GeneralToolReceipt, tool: {name:string;runId:string}) => {
                if (tool.name !== "propose_action") return undefined;
                const stored = receipt.receipt && typeof receipt.receipt === "object" ? receipt.receipt as {args?:ToolExecution["args"]} : {};
                const args = (receipt.args ?? stored.args) as ToolExecution["args"];
                const card = extractActionCard([{id:receipt.callId,tool:receipt.name,args}]);
                if (!card) return undefined;
                const user = conversation.state?.messages.find(message => message.runId === tool.runId && message.role === "user");
                const input = conversation.state?.inputs.find(input => input.messageId === user?.messageId);
                const promptRefs = input?.capabilityRefs.filter(isPromptRef).map(ref => ({kind:ref.kind,id:ref.id}));
                return <CardPreview card={{...card,promptRefs}} onConfirm={handleConfirmCard} disabled={isBusy || confirmedBook || Boolean(bookId)} confirmed={confirmedBook || Boolean(bookId)}/>;
              },
            } },
            composerOptions: { profileSelection: true, graphId: bookId ?? undefined, initialSummoned: summoned,
              onSummonedChange: (value: Summoned) => { currentCaps.current = value.caps; },
              strategy: bookStrategy ?? strategy ?? "fast", bookContext: {sessionKind:kind === "book" ? "book" as const : "book-create" as const, creationMode:"conversation" as const, brainstormCardId:initialInput?.brainstormCardId},
              initialMessage: initialInput ?? {text:initialInstruction ?? "",files}, autoSendInitial: true,
              transport: !bookId ? {prepareSession: async (id:string,signal:AbortSignal) => {await adoptGeneralSession(id,signal);}, submit: async (input: import("../lib/general-agent-contracts").AgentMessageInput) => {
                const response = await callAgent({background:true,...input.bookContext,sessionId:input.sessionId,messageId:input.messageId,
                  instruction:input.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n\n"),resourceRefs:input.parts.flatMap(part => part.type === "resource" ? [part.ref] : []),
                  model:input.model.model,service:input.model.service,thinking:input.thinking,creationStrategy:input.creationStrategy,requestedSkills:input.requestedSkills,disabledSkills:input.disabledSkills,
                  selectedSkillAssetIds:input.selectedSkillAssetIds,selectedSkillVersions:input.selectedSkillVersions,capabilityRefs:input.capabilityRefs});
                if (response.error && !response.details?.generalRunId) throw new Error(response.error.message);
                if (!response.details?.generalRunId) throw new Error("原任务回执尚未确认，请重试核对同一条消息");
                return {runId:response.details.generalRunId,...(response.error ? {domainError:response.error.message} : {})};
              }} : undefined,
              ...(bookId ? {autoRun,onAutoRunChange:(value:boolean)=>void changeAutoRun(value),autoRunDisabled:false} : {}),
            },
          } : {})}
        />
        {advanceNote && <div className="sim-advance-note">{advanceNote}</div>}
        {!onMasters && <><ChoicePointPanel gate={theater.gate} busy={theater.sending} onDecide={theater.decideGate} />{bookId && <WritersRoomPanel bookId={bookId} refreshKey={theater.gate?.stepId ?? ""} />}</>}
      </div>

      {/* ── 右：产出 ── */}
      <ProductionPanel
        bookId={bookId ?? null}
        onReviewTarget={setReviewTarget} reviewRequest={reviewRequest}
        snapshot={snapshot}
        chapters={theater.chapters}
        noOrchestration={noOrchestration}
        {...(!onMasters && theater.activeSession?.members.length ? { cast: {
          members: theater.activeSession.members,
          speaking: theater.activeTyping?.name ?? null,
          onChat: openDirect,
          onOpenProfile: openProfile,
        } } : {})}
      />

      {profile && (
        <AgentProfileModal
          target={profile}
          onClose={() => setProfile(null)}
          onChat={profile.kind === "agent" && SIX_AGENTS.some(a => a.name === profile.name) ? undefined : openDirect}
          onPortrait={theater.setAgentPortrait}
        />
      )}

      {creatingGroup && (
        <CreateGroupDialog
          agents={theater.roster.agents}
          extraNames={theater.roster.extras}
          {...(userAgent?.enabled ? { self: { uid: userAgent.uid, name: userAgent.name, desc: userAgent.bio } } : {})}
          namePreview={groupNamePreview}
          onClose={() => setCreatingGroup(false)}
          onCreate={createGroup}
        />
      )}
      {coCreating && bookId && (
        <CoCreateDialog bookId={bookId} title={bookId} open onClose={() => setCoCreating(false)} onLeft={() => nav("/library")} />
      )}
    </div>
    </PortraitProvider>
  );
}


/* ── 建书意图卡 ── */
function CardPreview({
  card, onConfirm, disabled, confirmed,
}: {
  readonly card: ActionCard;
  readonly onConfirm: (card: ActionCard, title: string) => void;
  readonly disabled: boolean;
  readonly confirmed?: boolean;
}) {
  const candidates = card.createBook.titleCandidates?.length
    ? card.createBook.titleCandidates
    : [card.createBook.title];
  const [title, setTitle] = useState(card.createBook.title || candidates[0]!);
  const [expanded, setExpanded] = useState(false);
  const cb = card.createBook;

  return (
    <div className="conv-card">
      <div className="conv-card-header">
        <Sparkles size={13} />
        <span>{card.title || "建书意图卡"}</span>
      </div>
      <div className="conv-card-body">
        {card.summary && <p className="conv-card-summary">{card.summary}</p>}

        <div className="conv-card-field">
          <span className="conv-card-label">
            书名{candidates.length > 1 ? `（${candidates.length} 选 1）` : ""}
          </span>
          <BookTitleField candidates={candidates} title={title} onChange={setTitle} disabled={disabled} variant="conv-card" />
        </div>

        <div className="conv-card-meta">
          {cb.genre && <span>题材 {cb.genre}</span>}
          {cb.platform && <span>平台 {PLATFORM_LABELS[cb.platform] ?? cb.platform}</span>}
          {cb.targetChapters ? <span>{cb.targetChapters} 章</span> : null}
          {cb.chapterWordCount ? <span>{cb.chapterWordCount} 字/章</span> : null}
        </div>

        {cb.synopsis && (
          <div className="conv-card-field">
            <span className="conv-card-label">简介</span>
            <p className={`conv-card-synopsis ${expanded ? "" : "is-clamped"}`}>{cb.synopsis}</p>
          </div>
        )}

        {card.instruction && (
          <button className="conv-card-more" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "收起完整意图卡" : "展开完整意图卡"}
          </button>
        )}
        {expanded && <pre className="conv-card-raw">{card.instruction}</pre>}

        <Button
          variant="primary"
          size="md"
          className="conv-card-pos"
          onClick={() => onConfirm(card, title.trim())}
          disabled={disabled || !title.trim()}
        >
          {disabled && !confirmed ? <Loader2 size={14} className="spin" /> : <CheckCircle2 size={14} />}
          {confirmed ? "已确认建书" : "确认建书 · 开始铸造"}
        </Button>
      </div>
    </div>
  );
}

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  tomato: "番茄", qidian: "起点", feilu: "飞卢", other: "其他",
};

/**
 * 从工具执行里提建书确认卡。
 * 后端把它放在 propose_action 的 args 里，action==="create_book"。
 */
function extractActionCard(
  execs: ReadonlyArray<ToolExecution> | undefined,
): ActionCard | undefined {
  const exec = execs?.find(
    (e) => e.tool === "propose_action" && e.args?.action === "create_book" && e.args?.createBook,
  );
  const cb = exec?.args?.createBook;
  if (!exec || !cb?.title) return undefined;
  return {
    kind: "create_book",
    title: exec.args?.title ?? "建书意图卡",
    summary: exec.args?.summary ?? "",
    instruction: exec.args?.instruction ?? "",
    createBook: cb,
  };
}

/* ── 辅助函数 ── */
