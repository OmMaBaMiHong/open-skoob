import { EMPTY_SUMMON, type Summoned } from "../types/composer";
import { mergeChapterThinking, type ChapterThinking } from "../lib/chapter-thinking";
import { GenerationPreview } from "../components/GenerationPreview";
import { ThinkingOutput } from "../components/ThinkingOutput";
import { CreationDraftScope } from "../components/CreationDraftScope";
import { WorkflowStageRail } from "../components/WorkflowStageRail";
import { BlockWallBackground } from "../components/BlockWallBackground";
import { BookSyncStatus } from "../components/BookSyncStatus";
import { BookCreationSettings } from "../components/BookCreationSettings";
import { AgentConfigurationToggle } from "../components/agent/AgentConfigurationPanel";
import { readModelChoice, modelChoiceParams } from "../lib/model-choice";
import { WritersRoomPanel } from "../components/WritersRoomPanel";
import { BranchesPanel } from "../components/BranchesPanel";
import { ChapterActivity } from "../components/ChapterActivity";
import { activitySummary, mergeCreationActivity, workflowIsBusy, type CreationActivity } from "../lib/creation-activity";
import { reduceExecutionLog, type ExecutionLogLines } from "../lib/execution-log";
import { ExecutionLog } from "../components/ExecutionLog";
import { useFollowOutput } from "../hooks/use-follow-output";
import { fetchRequestModel, chapterBodyKey, fetchCreationPreview, fetchStepPreviewText, fetchLiveChapter, saveChapterText, type LiveChapter } from "../lib/api";
import { catalogChapters, needsCreationPreviewReload, reduceCreationPreview, restoreCreationPreview, previewText, outlineProgressLabel, type CreationPreview, type OutlinePreview } from "../lib/creation-preview";
import { EMPTY_PROGRESS, reduceAgentProgress, withWorkflowProgress } from "../lib/agent-progress";
import { useMembership } from "../hooks/use-membership";
import { useFeatureAllowed } from "../hooks/use-features";
import { nextWorkbenchPoll } from "../lib/workbench-sync";
/**
 * WorkbenchPage —— 引导模式（向导）
 *
 * 引导模式 = 后端 approvalPolicy:"review"：每一步生成完停在 awaiting_review，
 * 等用户「通过」或「重铸」。这一页就是那个闸门的 UI。
 *
 * 真相源是 workflow 快照（GET /books/:id 内联返回），不是前端自己的状态机：
 *   snapshot.status === "running"          → 生成中，推进条禁用
 *   snapshot.status === "awaiting_review"  → 亮出「通过 / 重铸」
 *   snapshot.status === "succeeded"        → 全书完成
 *   step.status === "confirmed"            → 该步已过闸
 *
 * 「通过 / 重铸」没有独立 REST 路由，走 /agent 的 loop_review 意图
 * （见 api.ts reviewLoopStep）——所以本页需要一个会话。
 */
import { Fragment, useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useParams, useLocation, Link, useNavigate } from "react-router-dom";
import {
  Loader2, RotateCcw, AlertCircle,
  ChevronDown, Info, Pause, Play, ListChecks,
} from "lucide-react";
import {
  adoptLegacyBook, abortSession, cancelQueuedAgentJob,
  AgentEventSource, restoreWorkbenchSession, pauseLoop, fetchLoopState, reviewLoopStep,
  fetchAutoRun, setAutoRun as saveAutoRun,
  regenerateLoopStep, resumeLoop, fetchChatMessages, fetchNovelExpertPortraits,
  type AgentEvent, type ChapterSummary, type RoomReview,
} from "../lib/api";
import {
  CREATION_LOOP_STEP_TYPES, CREATION_STEP_LABELS_ZH, CREATION_STEP_SUBTITLES,
  CREATION_STEP_INPUTS, TIANYAN_ROUNDS,
  STEP_AUTHOR, stepTypeOf, chapterNumberOf, isAwaitingReview, isLoopRunning, creationStepLabel,
  type CreationLoopStepType, type WorkflowSnapshot, type WorkflowStepSnapshot,
} from "../types/creation-loop";
import { SimulationPanel, shouldShowSimulation } from "../components/SimulationPanel";
import { useSimulationFeed } from "../hooks/use-simulation-feed";
import { useSimulationSettings } from "../hooks/use-simulation-settings";
import { useBookCreationThinking } from "../hooks/use-book-creation-thinking";
import { StepOutput } from "../components/StepOutput";
import { DeAiPanelView, useDeAiPanel } from "../components/DeAiPanel";
import { buildTianAnnotations, layoutAnnotations } from "../lib/deai-annotations";
import { WorkflowError } from "../components/WorkflowError";
import { isModelAvailabilityError, summarizeWorkflowError } from "../lib/workflow-error";
import {
  SIM_STAGE_OF_STEP, SIM_CONFIG_STAGE_OF_STEP,
} from "../lib/sim-feed";
import { CastPanel, type CastState, type CastChapter } from "../components/CastPanel";
import { TheaterMasks } from "../components/WbTopIcons";
import { DeconstructionLayout } from "../components/agent/DeconstructionLayout";
import { CopilotPanel, type CopilotMessage, type CopilotPanelHandle } from "../components/CopilotPanel";
import { ModelPicker } from "../components/ModelPicker";
import type { AgentConversationReviewTarget as AgentInteractionTarget } from "../hooks/use-agent-conversation";
import { adoptGeneralSession } from "../lib/general-agent-api";
import { useAgentConversation } from "../hooks/use-agent-conversation";
import { useComposerData } from "../hooks/use-composer-data";
import { IntentDraftStage, type DraftPhase, type IntentDraftHandle } from "../components/IntentDraftStage";
import { restoreCopilotMessages, reduceCopilotEvent, finishCopilotMessage, discussWorkbench, requireAgentSuccess, type WorkbenchMessageInput, type WorkbenchReviewAction } from "../lib/workbench-chat";
import { WorkbenchGraphPage } from "./WorkbenchGraphPage";
import { Button } from "../components/ui/Button";
import { WorkbenchTaskPanel } from "../components/WorkbenchTaskPanel";
import { SourceInheritanceNotice } from "../components/SourceInheritanceNotice";
import { StyleAssetPicker } from "../components/StyleAssetPicker";
import { useBookChapterCatalog } from "../hooks/use-book-chapter-catalog";
import { useBookSettings } from "../hooks/use-book-settings";
import { BookSettingsNavigation, BookSettingsStage } from "../components/BookSettings";
import { PortraitProvider, type PortraitSource } from "../components/simulation/PortraitContext";
import { SIX_AGENTS } from "../types/agents";
import { readAuth } from "../lib/auth-storage";
import { AGENT_MEDIA_CHANGED } from "../lib/production-api";

type StepState = "idle" | "running" | "review" | "done" | "failed";

/** 展示态 → 左栏档案态（含失败态）。 */
function castStateFor(st: StepState): CastState {
  if (st === "review") return "review";
  if (st === "running") return "active";
  if (st === "idle") return "waiting";
  return st; // done | failed
}

/** 单个 workflow 步骤 → 展示态。`isCurrent` 区分「真的在跑」和「排在后面还没轮到」。 */
function stepStateOf(step: WorkflowStepSnapshot, isCurrent: boolean, workflowRunning = false): StepState {
  if (step.status === "failed") return isCurrent && workflowRunning ? "running" : "failed";
  if (step.status === "confirmed") return "done";
  if (step.status === "awaiting_review") return "review";
  if (step.status === "running" || step.status === "pending") return isCurrent ? "running" : "idle";
  if (step.status === "completed") return "review";
  return "idle";
}

export function WorkbenchPage() {
  const { bookId } = useParams<{ bookId?: string }>();
  return bookId ? <WorkbenchContent key={bookId} />
    : <CreationDraftScope>{id => <WorkbenchContent key={id} draftId={id} />}</CreationDraftScope>;
}

function WorkbenchContent({ draftId }: { draftId?: string }) {
  const { bookId } = useParams<{ bookId?: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const routeState = (location.state ?? null) as
    | { instruction?: string; strategy?: "fast" | "simulate"; initialInput?: WorkbenchMessageInput }
    | null;
  const instruction = routeState?.instruction ?? "";
  const [routeStrategy, setRouteStrategy] = useState<"fast" | "simulate">(routeState?.strategy ?? "fast");
  /** 还没有 bookId = 处在「意图卡建书」阶段（六步的第 ① 步）。 */
  const preBook = !bookId;
  const [draftPhase, setDraftPhase] = useState<DraftPhase>("idle");
  const [intentReview, setIntentReview] = useState<WorkbenchReviewAction>();
  const draftRef = useRef<IntentDraftHandle>(null);
  const copilotRef = useRef<CopilotPanelHandle>(null);
  const [intentSourceCount, setIntentSourceCount] = useState(0);
  const [intentSummoned, setIntentSummoned] = useState<Summoned>(routeState?.initialInput?.summoned ?? EMPTY_SUMMON);

  const [reviewTarget, setReviewTarget] = useState<AgentInteractionTarget | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [loopId, setLoopId] = useState<string | null>(null);
  const [currentTitle, setCurrentTitle] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<WorkflowSnapshot | null>(null);
  const workflowBusy = workflowIsBusy(snapshot?.status);
  const [activities, setActivities] = useState<Record<string, CreationActivity>>({});
  const [strategy, setStrategy] = useState<"fast" | "simulate" | null>(null);
  /** 推演产物是否真的存在（判据见 api.ts fetchLoopState 的注释）。 */
  const [hasSim, setHasSim] = useState(true);
  const [connected, setConnected] = useState(false);
  const [executionModel, setExecutionModel] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const statusRef = useRef<WorkflowSnapshot | null>(null);
  const refreshFlight = useRef<Promise<WorkflowSnapshot | null> | null>(null);
  const currentBook = useRef(bookId);
  currentBook.current = bookId;
  useEffect(() => {
    refreshFlight.current = null;
    statusRef.current = null;
    setSnapshot(null);
    setLastUpdated(null);
    setLoopId(null);
    setCurrentTitle(null);
    setSessionId(null);
    setProgress(EMPTY_PROGRESS);
    setCreationPreview(null);
    setThinking(null);
    setOutlinePreview(null);
    setActivities({});
    setGovernance(null);
    setError(null);
    setSyncError(null);
  }, [bookId]);
  const [error, setError] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  // The book's workflow and table of contents start first. Ancillary panels
  // can still load when a workflow read fails, for legacy books and recovery.
  const panelsBook = lastUpdated !== null || syncError !== null ? bookId : undefined;
  const [chapterToolbar, setChapterToolbar] = useState<HTMLDivElement | null>(null);
  const [chapterDetails, setChapterDetails] = useState<HTMLDivElement | null>(null);
  const [taskOpen, setTaskOpen] = useState(false);
  const [creationSettingsBook, setCreationSettingsBook] = useState<string | null>(null);
  const creationSettingsId = useId();
  const [taskAnchor, setTaskAnchor] = useState<HTMLElement | null>(null);
  const taskButtonRef = useRef<HTMLButtonElement>(null);
  const pendingKeys = useRef<ReadonlyArray<string>>([]);
  const [seenPending, setSeenPending] = useState<ReadonlyArray<string>>([]);
  const [roomRevision, setRoomRevision] = useState(0);
  const closeTask = useCallback(() => { setSeenPending(pendingKeys.current); setTaskOpen(false); }, []);
  const [pendingOpen, setPendingOpen] = useState(true);
  const [roomPending, setRoomPending] = useState<{ bookId: string; reviews: ReadonlyArray<RoomReview> } | null>(null);
  const onRoomPending = useCallback((id: string, reviews: ReadonlyArray<RoomReview>) => setRoomPending({ bookId: id, reviews }), []);
  const reviewLock = useRef(false);
  const [assistantRequest, setAssistantRequest] = useState(0);
  const [progress, setProgress] = useState(EMPTY_PROGRESS);
  const [execLines, setExecLines] = useState<ExecutionLogLines>([]);
  const membership = useMembership();
  const portraitOwner = readAuth()?.userId;
  const [expertPortraits, setExpertPortraits] = useState<{ owner: string; agents: PortraitSource[] }>();
  useEffect(() => {
    if (!portraitOwner) return;
    let request: AbortController | undefined;
    const refresh = () => {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      void fetchNovelExpertPortraits(controller.signal).then(({ agents }) => {
        if (controller.signal.aborted) return;
        setExpertPortraits({ owner: portraitOwner, agents: agents.map(agent => {
          const legacy = SIX_AGENTS.find(persona => persona.backendAgent === agent.role);
          return { name: agent.name, portraitUrl: agent.portraitUrl,
            identities: [agent.uid, ...(agent.role ? [agent.role] : []), ...(legacy ? [legacy.role, legacy.name] : [])] };
        }) });
      }).catch(() => undefined);
    };
    refresh();
    window.addEventListener(AGENT_MEDIA_CHANGED, refresh);
    return () => { request?.abort(); window.removeEventListener(AGENT_MEDIA_CHANGED, refresh); };
  }, [portraitOwner]);
  const canSimulate = useFeatureAllowed("novel.simulate");
  const [busy, setBusy] = useState(false);
  /** 手动编辑正文保存后 +1：目录、正文区跟着重读。聊天修订完成则跟 chatBusy 一起重读。 */
  const [chapterTick, setChapterTick] = useState(0);
  const [creationPreview, renderCreationPreview] = useState<CreationPreview | null>(null);
  const latestPreview = useRef<CreationPreview | null>(null);
  const setCreationPreview = useCallback((update: CreationPreview | null | ((previous: CreationPreview | null) => CreationPreview | null)) => {
    latestPreview.current = typeof update === "function" ? update(latestPreview.current) : update;
    renderCreationPreview(latestPreview.current);
  }, []);
  const [thinking, setThinking] = useState<ChapterThinking | null>(null);
  const viewedPreviewStep = useRef<string | null>(null);
  const [outlinePreview, setOutlinePreview] = useState<OutlinePreview | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const composer = useComposerData({ ...(bookId ? { graphId: bookId } : {}), preserveExplicitModel: true, lazyAgents: true, skillDomain: "novel" });
  const refreshedFailure = useRef<string | null>(null);
  const currentStep = snapshot?.steps.find(step => step.id === snapshot.currentStepId);
  const modelFailure = currentStep?.status === "failed" && isModelAvailabilityError(currentStep.error)
    ? JSON.stringify([snapshot?.workflowId, currentStep.id, currentStep.attempt]) : null;
  const { loadModels } = composer;
  useEffect(() => {
    if (!modelFailure || refreshedFailure.current === modelFailure) return;
    refreshedFailure.current = modelFailure;
    loadModels(true);
  }, [modelFailure, loadModels]);
  /**
   * 用户点开的步骤 **id**（不是类型）；null = 跟随当前步。
   *
   * 必须精确到 id：章节是 chapter_write-1 / -2 / … 一步一章，只记类型的话
   * 「回去看第 1 章」永远落到最新那一章上——用户找不到旧章的入口就是这么来的。
   */
  const [viewing, setViewingStep] = useState<string | null>(null);
  const [viewingGraph, setViewingGraph] = useState(false);
  const [viewingSetting, setViewingSetting] = useState<string | null>(null);
  const settings = useBookSettings(bookId, viewingGraph ? viewingSetting : null, `${snapshot?.currentStepId ?? ""}:${snapshot?.status ?? ""}:${chapterTick}`);
  const [plannedChapterNumber, setPlannedChapterNumber] = useState<number | null>(null);
  const { chapters: chapterIndex, reload: reloadCatalog } = useBookChapterCatalog(bookId);
  useEffect(() => { setPlannedChapterNumber(null); }, [bookId]);
  const setViewing = (stepId: string | null) => {
    setViewingGraph(false);
    setViewingSetting(null);
    setPlannedChapterNumber(null);
    setViewingStep(stepId);
  };
  /**
   * 全自动运行：不停下等确认，一路跑完。
   *
   * 按人按书存在后端（user_preference 的 workbench 域），刷新不丢；
   * 后端每到一道闸门重新读一次，所以中途打开立刻生效。
   */
  const [autoRun, setAutoRun] = useState(true);
  const [autoRunBusy, setAutoRunBusy] = useState(false);
  const [autoRunBook, setAutoRunBook] = useState<string | null>(null);
  const [autoRunError, setAutoRunError] = useState("");

  // 进页面读一次当前设置——它是存在后端的，刷新/换设备都该看到同一个状态。
  useEffect(() => {
    if (!panelsBook) return;
    let live = true;
    setAutoRunError("");
    setAutoRunBusy(false);
    void fetchAutoRun(panelsBook).then(on => {
      if (live) {
        setAutoRun(on);
        setAutoRunBook(panelsBook);
      }
    });
    return () => { live = false; };
  }, [panelsBook]);

  const toggleAutoRun = useCallback(async (on: boolean) => {
    if (!bookId || autoRunBook !== bookId || autoRunBusy || autoRun === on) return;
    setAutoRunBusy(true);
    setAutoRunError("");
    // 先落到界面上：这是个开关，等一个网络往返才动会让人以为没点上。
    setAutoRun(on);
    try {
      const res = await saveAutoRun({ bookId, autoRun: on, loopId });
      if (currentBook.current === bookId) setAutoRun(res.autoRun);
    } catch (cause) {
      if (currentBook.current === bookId) {
        setAutoRun(!on);
        setAutoRunError(cause instanceof Error ? cause.message : "保存推进方式失败");
      }
    } finally {
      if (currentBook.current === bookId) setAutoRunBusy(false);
    }
  }, [bookId, loopId, autoRunBook, autoRunBusy, autoRun]);
  /** 本步治理链进度（SSE write/audit/revise 推出来的） */
  const [governance, setGovernance] = useState<string | null>(null);
  /** 六师随行的真实讨论回复，以及独立重写操作的提交状态。 */
  /**
   * 仿真直播流。**数据源是 PG**（`chat_session` / `chat_message`）：
   * 后端 pushSimulationRound 每轮写一次库，这里按「正在看的那一步」的 stage
   * 把场次读回来。
   *
   * 早先是从会话消息里解析 `tianyan_dialogue` 工具卡拼出来的 —— 同一轮被写进
   * 本书**每一个**会话，实测放大了 34.5 倍，还得靠「轮号有没有回退」去猜分场。
   * 现在一个 chat_session 就是一场，不用猜。
   */
  const bookThinking = useBookCreationThinking(panelsBook);
  /** SSE 每来一批消息就 +1，触发增量重拉（下面有合并，不会一条一拉）。 */
  const [simTick, setSimTick] = useState(0);
  const simTickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * 合并 SSE 抖动：一轮仿真会推好几条消息，逐条重拉纯属浪费。
   * 1.2s 的延迟在「一轮要跑好几秒」的直播里看不出来。
   */
  const simHistoryCursor = useRef(-1);
  const pendingSimCursor = useRef(-1);
  const bumpSim = useCallback((sequence?: number) => {
    pendingSimCursor.current = Math.max(pendingSimCursor.current, sequence ?? Infinity);
    if (simTickTimer.current) return;
    simTickTimer.current = setTimeout(() => {
      simTickTimer.current = null;
      if (simHistoryCursor.current < pendingSimCursor.current) setSimTick(t => t + 1);
      pendingSimCursor.current = -1;
    }, 1200);
  }, []);
  useEffect(() => () => { if (simTickTimer.current) clearTimeout(simTickTimer.current); }, []);

  const lastPreviewFetchRef = useRef<{ key: string; at: number } | null>(null);
  const lastRefreshAtRef = useRef(0);
  useEffect(() => {
    lastPreviewFetchRef.current = null;
    lastRefreshAtRef.current = 0;
  }, [bookId]);

  /* First load and disconnected reconciliation share one in-flight request. */
  const refresh = useCallback(async () => {
    if (!bookId) return null;
    if (refreshFlight.current) return refreshFlight.current;
    const request = fetchLoopState(bookId).then((st) => {
      if (currentBook.current !== bookId) return null;
      setSyncError(null);
      if (st.snapshot && st.snapshot.status !== "failed") setError(null);
      const previous = statusRef.current;
      if (previous && st.snapshot && previous.workflowId === st.snapshot.workflowId && previous.version > st.snapshot.version) return previous;
      setSnapshot((previous) => previous && st.snapshot && previous.workflowId === st.snapshot.workflowId && previous.version > st.snapshot.version ? previous : st.snapshot);
      statusRef.current = st.snapshot;
      setLoopId(st.loopId);
      setCurrentTitle(st.title ?? null);
      setStrategy(st.strategy);
      setHasSim(st.hasSimulation);
      setExecutionModel(st.executionModel ? `${st.executionModel.service} / ${st.executionModel.model}` : null);
      setLastUpdated(Date.now());
      if (st.snapshot) {
        const stepId = st.snapshot.currentStepId ?? undefined;
        const previewKey = `${bookId}:${stepId ?? ""}`;
        const now = Date.now();
        if (lastPreviewFetchRef.current?.key !== previewKey || now - lastPreviewFetchRef.current.at > 400) {
          lastPreviewFetchRef.current = { key: previewKey, at: now };
          void fetchCreationPreview(bookId, stepId).then(data => {
            if (currentBook.current !== bookId) return;
            if (!viewedPreviewStep.current || data.preview?.stepId === viewedPreviewStep.current) {
              setCreationPreview(previous => restoreCreationPreview(previous?.stepId === data.preview?.stepId ? previous : null, data.preview));
            }
            if (data.activity) setActivities(previous => { const next = mergeCreationActivity(previous[data.activity!.stepId],data.activity!,bookId); return next ? {...previous,[next.stepId]:next} : previous; });
            setOutlinePreview(data.outline);
          }).catch(() => undefined);
        }
      }
      lastRefreshAtRef.current = Date.now();
      return st.snapshot;
    }).catch((error: unknown) => {
      if (currentBook.current === bookId) setSyncError(`进度读取失败，将在重连后重试：${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }).finally(() => { if (refreshFlight.current === request) refreshFlight.current = null; });
    refreshFlight.current = request;
    return request;
  }, [bookId]);

  const conversation = useAgentConversation({ session: bookId ? { kind: "binding", binding: { kind: "book", id: bookId } } : { kind: "session", sessionId },
    useBookThinking: Boolean(bookId),
    interactionKey: snapshot?.version, reviewTarget, onProgress: reason => {
      if (reason === "restored") return;
      void refresh().catch(() => undefined);
      setChapterTick(value => value + 1);
    },
    activity: { running: workflowBusy, since: snapshot?.steps.find(step => step.id === snapshot.currentStepId)?.startedAt, message: workflowBusy ? `正在执行${snapshot?.currentStepId ? creationStepLabel(snapshot.currentStepId) : "创作任务"}${creationPreview && creationPreview.bookId === bookId && creationPreview.stepId === snapshot?.currentStepId ? ` · 已输出 ${previewText(creationPreview.text, creationPreview.structured).length} 字` : ""}` : snapshot?.status === "paused" ? "任务已暂停，已有内容保留" : "" },
    operationActivity: { running: busy, message: "正在提交创作操作" },
  });
  const chatBusy = !!conversation.activity?.running && !workflowBusy;
  useEffect(() => { if (bookId && conversation.sessionId) setSessionId(conversation.sessionId); }, [bookId, conversation.sessionId]);

  useEffect(() => {
    if (!bookId || connected) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (document.visibilityState === "hidden") return;
      try { await refresh(); }
      catch { /* refresh owns the recoverable read error. */ }
      const wait = nextWorkbenchPoll(statusRef.current?.status, connected, document.hidden);
      if (!cancelled && wait !== null) timer = setTimeout(() => void tick(), wait);
    };
    void tick();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [bookId, refresh, connected]);

  const progressSession = useRef(sessionId);
  progressSession.current = sessionId;
  /* ── SSE：治理链提示 + 步骤过闸后立刻刷新（不等下一次轮询） ── */
  useEffect(() => {
    // 建书阶段已有 IntentDraftStage 的连接，无需再占一个同源连接。
    if (!bookId) return;
    let subscribed = true;
    const pendingReads = new Map<string, Record<string, unknown>>();
    const recoverText = async (stepId: string, update: Record<string, unknown>) => {
      const fetching = pendingReads.has(stepId);
      pendingReads.set(stepId, update);
      if (fetching) return;
      try {
        let requested: Record<string, unknown> | undefined;
        let restored: CreationPreview | null = latestPreview.current;
        do {
          requested = pendingReads.get(stepId);
          const {preview} = await fetchStepPreviewText(bookId, stepId);
          if (!subscribed || currentBook.current !== bookId || (viewedPreviewStep.current && viewedPreviewStep.current !== stepId)) return;
          if (preview?.stepId === stepId) {
            restored = restoreCreationPreview(latestPreview.current?.stepId === stepId ? latestPreview.current : null, preview);
            latestPreview.current = restored;
            setCreationPreview(previous => restoreCreationPreview(previous?.stepId === stepId ? previous : null, preview));
          }
        } while (pendingReads.get(stepId) !== requested && needsCreationPreviewReload(restored, pendingReads.get(stepId)!));
        // If a contiguous delta arrived while the HTTP recovery was in flight, apply it instead of dropping it.
        const trailing = pendingReads.get(stepId);
        if (trailing && trailing !== requested && !needsCreationPreviewReload(restored, trailing)) {
          setCreationPreview(previous => reduceCreationPreview(previous, trailing, bookId));
        }
      } catch { /* The next update or reconnection can read the durable step again. */ }
      finally { pendingReads.delete(stepId); }
    };
    const handle = (event: AgentEvent) => {
      const d = (event.data ?? {}) as Record<string, unknown>;
      if (typeof d.bookId === "string" && d.bookId !== bookId) return;
      setProgress(previous => reduceAgentProgress(previous, event, progressSession.current));
      setExecLines(previous => reduceExecutionLog(previous, event, { bookId }));

      switch (event.type) {
        case "creation-loop:outline-progress":
          void fetchCreationPreview(bookId).then(data => { if (currentBook.current === bookId) setOutlinePreview(data.outline); }).catch(() => undefined);
          break;
        case "room:gate":
          setRoomRevision(value => value + 1);
          break;
        case "creation-loop:catalog":
          reloadCatalog(event.sequence);
          break;
        case "creation-loop:activity":
          if ((d as { stepId?: unknown; items?: Array<{ status?: string }> }).stepId === statusRef.current?.currentStepId
            && Array.isArray((d as { items?: Array<{ status?: string }> }).items)
            && (d as { items: Array<{ status?: string }> }).items.some(item => item.status === "running")) {
            setError(null);
          }
          setActivities(previous => {
            const incoming = d as unknown as CreationActivity;
            const next = mergeCreationActivity(previous[incoming.stepId],incoming,bookId);
            return next ? {...previous,[next.stepId]:next} : previous;
          });
          break;
        case "chapter:thinking":
          setThinking(previous => mergeChapterThinking(previous, d));
          break;
        case "creation-loop:text":
          if (d.phase === "delta" && d.stepId === statusRef.current?.currentStepId) setError(null);
          if (typeof d.stepId === "string" && (!viewedPreviewStep.current || d.stepId === viewedPreviewStep.current)) {
            if (needsCreationPreviewReload(latestPreview.current, d)) void recoverText(d.stepId, d);
            else setCreationPreview(previous => reduceCreationPreview(previous, d, bookId));
          }
          if (d.phase === "complete" && d.stepId === "outline" && bookId) {
            void fetchCreationPreview(bookId).then(data => { if (currentBook.current === bookId) setOutlinePreview(data.outline); }).catch(() => undefined);
          }
          break;
        case "craft:active":
          setGovernance(({planner:"规划师 · 细化章纲",composer:"编排师 · 整理上下文",writer:"执笔师 · 撰写中","length-normalizer":"执笔师 · 调整篇幅",auditor:"审校师 · 审校中",reviser:"修订师 · 修订中",settler:"结算师 · 更新状态"} as Record<string,string>)[String(d.stage)] ?? null);
          break;
        case "write:start": setGovernance("执笔师 · 撰写中"); break;
        case "audit:start": setGovernance("审校师 · 一致性审计"); break;
        case "revise:start": setGovernance("修订师 · 定向修订"); break;
        case "write:complete":
        case "audit:complete":
        case "revise:complete": setGovernance(null); break;
        case "creation-loop:reviewed":
        case "creation-loop:advanced":
        case "creation-loop:completed":
          setError(null);
          setGovernance(null);
          if (d.snapshot) {
            const next = d.snapshot as WorkflowSnapshot;
            setSnapshot((previous) => previous && previous.workflowId === next.workflowId && previous.version > next.version ? previous : next);
            if (!statusRef.current || statusRef.current.workflowId !== next.workflowId || statusRef.current.version <= next.version) statusRef.current = next;
            setLastUpdated(Date.now());
          } else if (d.progress || typeof d.version === "number") {
            const change = d.progress as WorkflowSnapshot | undefined;
            const workflowId = change?.workflowId ?? d.loopId;
            const version = change?.version ?? (d.version as number);
            const previous = statusRef.current;
            if (previous && previous.workflowId === workflowId && previous.version >= version) break;
            const step = change?.steps.find(row => row.id === change.currentStepId);
            // A single start event (plus workflow.started for a queued book) cannot insert other steps.
            if (change && d.transition === "started" && previous && previous.workflowId === workflowId && change.status === "running" && step?.status === "running"
              && change.version === previous.version + (previous.status === "queued" ? 2 : 1)
              && previous.steps.some(row => row.id === step.id)) {
              const next = { ...previous, ...change, steps: previous.steps.map(row => row.id === step.id ? step : row) };
              statusRef.current = next;
              setSnapshot(next);
              setLastUpdated(Date.now());
            } else {
              void refresh().then(latest => {
                // A resume and its step start can share an in-flight read that saw only the resume.
                if (currentBook.current === bookId && latest && latest.workflowId === workflowId && latest.version < version) return refresh();
              }).catch(() => undefined);
            }
          } else void refresh().catch(() => undefined);
          break;
        case "stream:resync":
          if (previouslyConnected || Date.now() - lastRefreshAtRef.current > 1500) {
            reloadCatalog(event.sequence);
            void refresh().catch(() => undefined);
            setChapterTick(tick => tick + 1);
          }
          bumpSim(event.sequence);
          break;
        case "creation-loop:error":
          setError(typeof d.error === "string" ? d.error : typeof d.message === "string" ? d.message : "编排出错");
          break;
        // 只当作「有新东西了」的信号：内容以 PG 为准，这里不解析消息体。
        case "chat:round":
          if (typeof d.bookId === "string" && d.bookId !== bookId) break;
          bumpSim(event.sequence);
          break;
        default: break;
      }
    };
    let previouslyConnected = false;
    const es = new AgentEventSource(handle, undefined, { watchBookId: bookId, pauseWhenHidden: true, onConnectionChange: (state) => {
      setConnected(state === "connected");
      if (state === "connected") {
        // The first stream sends resync; a resumed cursor may have no new frames.
        if (previouslyConnected && Date.now() - lastRefreshAtRef.current > 1000) { void refresh().catch(() => undefined); bumpSim(); }
        previouslyConnected = true;
      }
    } });
    es.connect();
    const restore = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastRefreshAtRef.current > 1000) void refresh().catch(() => undefined);
      bumpSim();
    };
    document.addEventListener("visibilitychange", restore);
    return () => { subscribed = false;
      document.removeEventListener("visibilitychange", restore);
      es.disconnect();
    };
  }, [bookId, refresh, bumpSim, reloadCatalog]);

  /* ── 派生：每个步骤类型的状态 ── */
  const byType = useMemo(() => {
    const map = new Map<CreationLoopStepType, WorkflowStepSnapshot>();
    for (const s of snapshot?.steps ?? []) {
      const type = stepTypeOf(s.id);
      if (!type || type === "anchor") continue;
      const prev = map.get(type);
      // 章节步骤有很多个：保留"最新一个未确认的"，都确认了就保留最后一个
      if (!prev || prev.status === "confirmed") map.set(type, s);
    }
    return map;
  }, [snapshot]);

  const currentType = snapshot?.currentStepId ? stepTypeOf(snapshot.currentStepId) : null;
  /** 正在看的那一步（精确到 id）。viewing 指定优先，否则跟随当前步。 */
  const viewingStep = useMemo(
    () => (viewing ? snapshot?.steps.find((s) => s.id === viewing) ?? null : null),
    [viewing, snapshot],
  );
  const viewingType = viewing ? stepTypeOf(viewing) : null;
  const activeType: CreationLoopStepType =
    (viewingType && viewingType !== "anchor" ? viewingType : null)
    ?? (currentType && currentType !== "anchor" ? currentType : null)
    ?? "intent";

  const stateOf = (type: CreationLoopStepType): StepState => {
    // 建书阶段：意图卡就是当前步，后面五步都还不存在
    if (preBook) return type !== "intent" ? "idle"
      : draftPhase === "ready" ? "review"
      : draftPhase === "error" ? "failed"
      : draftPhase === "idle" || draftPhase === "clarifying" ? "idle" : "running";
    const s = byType.get(type);
    if (!s) return "idle";
    return stepStateOf(s, currentType === type, workflowBusy);
  };

  /** 指定了 id 就看那一步，否则看这个类型的代表步。 */
  const activeStep = viewingStep ?? byType.get(activeType) ?? null;
  viewedPreviewStep.current = activeStep?.id ?? null;
  // 按步骤 id 判断是不是当前步：同类型的后续章节（还没开始）不能显示成「生成中」。
  const activeState = activeStep && viewingStep
    ? stepStateOf(viewingStep, snapshot?.currentStepId === viewingStep.id, workflowBusy)
    : stateOf(activeType);
  /** 「正在看的这一步」就是编排当前停着的那一步——只有它能走通过/重铸闸门。 */
  const isCurrent = !!activeStep && activeStep.id === snapshot?.currentStepId;

  /* 角色档案索引：大纲步的 roles[] 是全书唯一一份完整档案（人设/目标/冲突/
     能力/关系/成长）。后面几步只带名字，靠这个索引把同一个人接回同一份档案。 */
  const roleIndex = useMemo(() => {
    const index: Record<string, Record<string, unknown>> = {};
    for (const step of snapshot?.steps ?? []) {
      if (stepTypeOf(step.id) !== "outline") continue;
      const roles = (step.output?.roles ?? []) as ReadonlyArray<Record<string, unknown>>;
      if (!Array.isArray(roles)) continue;
      for (const role of roles) {
        const name = typeof role?.name === "string" ? role.name.trim() : "";
        if (name) index[name] = role;
      }
    }
    return index;
  }, [snapshot]);

  const { runs: simRuns, error: historyError } = useSimulationFeed(panelsBook, SIM_STAGE_OF_STEP[activeType], simTick, simHistoryCursor);
  const canAct =
    isCurrent && isAwaitingReview(snapshot?.status) && !!sessionId && !!loopId && !busy && !chatBusy;

  // 章号读「正在看的那一步」，不是编排当前步——回看第 1 章时标题不能写第 2 章。
  const chapterNo = activeStep ? chapterNumberOf(activeStep.id) : null;
  // 回看已写完的章节时读章节文件：聊天里修订旧章只改文件，步骤快照不变，
  // 不读文件的话作者永远看不到修订结果（2026-09-24《诡异收藏家》第 1 章）。
  const [liveChapter, setLiveChapter] = useState<{ key: string; version: number; chapter: LiveChapter } | null>(null);
  // Start the visible manuscript read before ancillary panels begin their passive reads.
  useLayoutEffect(() => {
    if (!bookId || activeType !== "chapter_write" || chapterNo === null || !activeStep?.output) return;
    const key = `${bookId}:${chapterNo}`;
    let cancelled = false;
    void fetchLiveChapter(bookId, chapterNo)
      .then(chapter => { if (!cancelled) setLiveChapter({ key, version: snapshot?.version ?? 0, chapter }); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [bookId, activeType, chapterNo, activeStep?.output, chatBusy, chapterTick]);
  const stepContent = typeof activeStep?.output?.content === "string" ? activeStep.output.content : "";
  const [editing, setEditing] = useState<{ key: string; text: string; saving: boolean; error: string } | null>(null);
  const editKey = `${bookId}:${chapterNo}`;
  // 章节正文一律显示书稿真相源里的版本；与生成时的快照不同（修订、编辑过）才加提示。
  const truthChapter = activeType === "chapter_write" && liveChapter?.key === `${bookId}:${chapterNo}` && liveChapter.version === snapshot?.version && liveChapter.chapter.content
    ? liveChapter.chapter : null;
  // 章节索引里的章纲摘要/章尾钩子：不随快照版本变化，正文页顶部/底部展示（旧书索引没有就不显示）。
  const chapterIndexMeta = activeType === "chapter_write" && liveChapter?.key === `${bookId}:${chapterNo}` ? liveChapter.chapter : null;
  useEffect(() => {
    const next = snapshot && activeStep?.output && isCurrent && !viewingGraph && plannedChapterNumber === null && editing?.key !== editKey
      ? {workflowId:snapshot.workflowId,stepId:activeStep.id,version:snapshot.version} : null;
    setReviewTarget(previous => previous?.workflowId === next?.workflowId && previous?.stepId === next?.stepId && previous?.version === next?.version ? previous : next);
  }, [snapshot, activeStep, isCurrent, viewingGraph, plannedChapterNumber, editing?.key, editKey]);
  const revisedChapter = truthChapter && stepContent && chapterBodyKey(truthChapter.content ?? "") !== chapterBodyKey(stepContent) ? truthChapter : null;
  const activeActivity = activeStep ? activities[activeStep.id] : undefined;
  const currentActivity = snapshot?.currentStepId ? activities[snapshot.currentStepId] : undefined;
  const chapterTask = snapshot?.currentStepId?.startsWith("chapter_write-");
  const writingThought = activeState === "running" && isCurrent && thinking && thinking.bookId === bookId
    && thinking.stepId === activeStep?.id && thinking.workflowId === snapshot?.workflowId
    && thinking.attempt !== undefined && thinking.attempt >= activeStep.attempt
    && !(creationPreview && creationPreview.requestId === thinking.requestId && !creationPreview.awaitingText
      && previewText(creationPreview.text, creationPreview.structured).trim())
    ? thinking.parts.map(part => part.text).join("\n") : "";
  const stageScroll = useFollowOutput(`${bookId}:${activeStep?.id}`, writingThought || creationPreview?.text, !viewingGraph && isCurrent && workflowBusy);
  useEffect(() => {
    if (!bookId || !activeStep?.id) return;
    const previewKey = `${bookId}:${activeStep.id}`;
    const now = Date.now();
    if (lastPreviewFetchRef.current?.key === previewKey && now - lastPreviewFetchRef.current.at <= 400) return;
    lastPreviewFetchRef.current = { key: previewKey, at: now };
    let cancelled = false;
    void fetchCreationPreview(bookId,activeStep.id).then(data => {
      if (cancelled || viewedPreviewStep.current !== activeStep.id) return;
      setCreationPreview(previous => restoreCreationPreview(!data.preview || previous?.stepId === data.preview.stepId ? previous : null, data.preview));
      if (data.activity) setActivities(previous => { const next = mergeCreationActivity(previous[data.activity!.stepId],data.activity!,bookId); return next ? {...previous,[next.stepId]:next} : previous; });
      if (stepTypeOf(activeStep.id) === "outline") setOutlinePreview(data.outline);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [bookId, activeStep?.id]);
  const titleOutput = snapshot?.steps.find(step => step.type === "title_synopsis")?.output;
  const intentOutput = snapshot?.steps.find(step => step.type === "intent")?.output;
  const savedTitle = currentTitle ?? titleOutput?.title ?? (intentOutput?.intent as { title?: string } | undefined)?.title;
  const bookTitle = bookId ? `《${typeof savedTitle === "string" ? savedTitle : bookId}》` : "尚未命名";

  // 目录生成即入索引，正文步骤之后才出现；两者合并显示。
  const castChapters = useMemo<ReadonlyArray<CastChapter>>(
    () => catalogChapters(chapterIndex, snapshot?.steps ?? [], snapshot?.currentStepId),
    [snapshot, chapterIndex],
  );
  const plannedChapter = chapterIndex.find(ch => ch.number === plannedChapterNumber) ?? null;

  /**
   * 面板实际展示的仿真：正文步再按**章**收一次。
   * stage 只能收窄到「正文预演」，第 1 章和第 2 章的预演都在这个桶里；
   * 看第 1 章却混进第 2 章的预演是错的。
   */
  const visibleRuns = useMemo(() => {
    if (activeType !== "chapter_write" || chapterNo === null) return simRuns;
    return simRuns.filter((r) => r.chapter === chapterNo);
  }, [simRuns, activeType, chapterNo]);
  const visibleRoundCount = useMemo(
    () => visibleRuns.reduce((n, r) => n + r.rounds.length, 0),
    [visibleRuns],
  );
  const simConfigStage = SIM_CONFIG_STAGE_OF_STEP[activeType];
  const showSimulationPanel = !preBook && simConfigStage && shouldShowSimulation(strategy, visibleRuns);
  const simulation = useSimulationSettings(strategy === "simulate" || showSimulationPanel ? panelsBook : undefined);
  const hasCurrentPreview = Boolean(creationPreview && creationPreview.bookId === bookId && creationPreview.stepId === activeStep?.id
    && previewText(creationPreview.text, creationPreview.structured));
  const hasVisibleLegacyOutlineDraft = Boolean(activeType === "outline" && outlinePreview?.text
    && (activeState === "running" || activeState === "failed" || snapshot?.status === "paused"));
  /** 弹窗锚点：关掉创作任务弹窗、滚到正文区的仿真块（直播中=直播流，其余=记录区）。 */
  const jumpToSimFeed = () => {
    closeTask();
    window.setTimeout(() => {
      document.getElementById("wb-sim-feed")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 60);
  };

  const clearStaleStepRun = (stepId?: string | null) => {
    setError(null);
    if (!stepId) return;
    setCreationPreview(previous => previous?.stepId === stepId ? null : previous);
    setThinking(previous => previous?.stepId === stepId ? null : previous);
    setActivities(previous => {
      if (!(stepId in previous)) return previous;
      const next = { ...previous };
      delete next[stepId];
      return next;
    });
  };

  /**
   * 重新生成任意一步（含已确认的历史章节）。走 /creation-loop/regenerate：
   * 只把该步打回重跑，不作废下游已确认的章节。
   */
  const regenerate = async (stepId: string, fb?: string) => {
    if (!bookId || !loopId || busy || chatBusy || workflowBusy) return false;
    setBusy(true);
    clearStaleStepRun(stepId);
    try {
      const choice = composer.selected ?? await fetchRequestModel();
      await regenerateLoopStep({
        bookId, loopId, stepId,
        service: choice.service, model: choice.id,
        ...(fb ? { feedback: fb } : {}),
      });
      setRejecting(false);
      setViewing(stepId);   // 停在这一章，看它重跑
      await refresh();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "重新生成失败");
      return false;
    } finally {
      setBusy(false);
    }
  };

  /* 章节过程卡的数据：章节索引里的审计/规范/结算留痕（章节步才取）。 */
  const chapterMeta = activeType === "chapter_write"
    ? chapterIndex.find(chapter => chapter.number === chapterNo) ?? null
    : null;

  /* ── 审阅动作 ── */
  const act = async (decision: "confirm" | "reject", fb?: string) => {
    if (!sessionId || !loopId || !bookId || !snapshot?.currentStepId || !canAct || reviewLock.current) return false;
    reviewLock.current = true;
    setBusy(true);
    setError(null);
    try {
      const accepted = await conversation.action(decision === "confirm" ? "confirm" : "reject", fb);
      if (!accepted) return false;
      setRejecting(false);
      setViewing(decision === "reject" ? snapshot.currentStepId : null);
      await (refreshFlight.current ?? refresh());
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
      return false;
    } finally {
      reviewLock.current = false;
      setBusy(false);
    }
  };

  /** 只有独立重写按钮把讨论内容提交为修改要求。 */
  const rewriteWithFeedback = async (text: string) => {
    // 当前步走确认门的 reject；回看的历史步（第 1 章等）走 regenerate。
    const ok = canAct ? await act("reject", text) : activeStep ? await regenerate(activeStep.id, text) : false;
    return ok;
  };

  const adoptBook = async () => {
    if (!bookId || busy || chatBusy) return;
    setBusy(true); setError(null);
    try {
      const choice = readModelChoice();
      await adoptLegacyBook(bookId, choice ? { service: choice.service, model: choice.id } : undefined);
      await refresh();
      await conversation.refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "接续失败"); }
    finally { setBusy(false); }
  };

  /**
   * 回看的历史步骤能不能就地重写。
   *
   * 通过/重铸闸门只对「编排当前停着的那一步」开放，所以写到第 2 章之后，
   * 第 1 章既点不了通过也点不了重铸——用户要改早先某一章时无路可走。
   * 已确认/已失败的历史步骤走 regenerate：只打回这一步，不动下游。
   *
   * 失败的当前步也放开：后端 rejectStep 本就允许 failed 步带 feedback 重跑
   * （harness 只拒 running/pending），以前禁着纯属前端自限——失败时只能
   * 原样重试、连"说要改什么"都做不到，输入框成了摆设。
   */
  const canRegenerate =
    !preBook && !!loopId && !busy && !chatBusy && !workflowBusy && !!activeStep
    && (!activeStep.output?.restoredFromFiles || !!activeStep.output?.priorChapterPlan)
    && (activeState === "failed" || (!isCurrent && activeState === "done"));
  /** 重写按钮的文案：章节步说「第 N 章」，其他步说步骤名。 */
  const regenLabel = chapterNo !== null
    ? `重新生成第 ${chapterNo} 章`
    : `重新生成「${CREATION_STEP_LABELS_ZH[activeType]}」`;

  /**
   * 失败恢复：workflow 落到 failed 后，通过/重铸都要求 awaiting_review，
   * 全都点不动 —— 不给一条出路的话这一步就是死胡同。
   * resume 会从失败处重新推进（后端沿用原策略与指令）。
   */
  const retryFailed = async () => {
    if (!bookId || !loopId || busy || chatBusy || workflowBusy) return;
    setBusy(true);
    if (snapshot?.status === "failed" || activeState === "failed") clearStaleStepRun(activeStep?.id ?? snapshot?.currentStepId);
    else setError(null);
    try {
      const choice = composer.selected ?? await fetchRequestModel();
      await conversation.action(snapshot?.status === "failed" ? "retry" : "resume", undefined, {
        service: choice.service, model: choice.id,
      });
      await (refreshFlight.current ?? refresh());
    } catch (e) {
      setError(e instanceof Error ? e.message : "重试失败");
    } finally {
      setBusy(false);
    }
  };

  const loopFailed = snapshot?.status === "failed" || activeState === "failed";

  /**
   * 草稿期重试：书与编排循环都还不存在，resume 无处可去（以前按钮点了静默返回，
   * 就是卡死感来源）——原样重发规划师上一次请求。
   */
  const retryDraft = async () => {
    if (!preBook || !draftRef.current || busy || chatBusy || workflowBusy) return;
    setBusy(true);
    setError(null);
    try {
      await draftRef.current.retry();
    } catch (e) {
      setError(e instanceof Error ? e.message : "重试失败");
    } finally {
      setBusy(false);
    }
  };

  const doneCount = CREATION_LOOP_STEP_TYPES.filter((t) => stateOf(t) === "done").length;

  /** 已铸档案的状态映射（含失败态）。 */
  const castStateOf = (t: CreationLoopStepType): CastState => castStateFor(stateOf(t));
  const attemptOf = (t: CreationLoopStepType): number => byType.get(t)?.attempt ?? 1;
  /** 还没轮到跑天衍（意图卡/世界观阶段），不是"没产出"。 */
  const pendingSim = activeType === "intent" || activeType === "worldview";

  const statusNeedsAttention = Boolean(error || syncError || historyError || snapshot?.status === "failed" || (strategy === "simulate" && !hasSim && !pendingSim));
  /*
   * 状态位只说任务状态，不再拿引擎名（快速直出/世界模拟）充当空闲文案——
   * 引擎是书的属性不是任务的状态，它有自己的徽标。
   */
  const taskStatusLabel = snapshot?.status === "failed" ? "本步中断" : statusNeedsAttention ? "需要处理"
    : workflowBusy ? "运行中" : snapshot?.status === "paused" ? "已暂停"
    : snapshot?.status === "awaiting_review" ? "待审阅" : snapshot?.status === "succeeded" ? "已完成"
    : snapshot?.status === "queued" ? "排队中"
    : !preBook && !connected ? "同步中" : "待继续";
  /** 引擎徽标：仿真书亮「推演」，快速直出的书亮「直出」；还没读到策略时不显示。 */
  const fastEngine = strategy === "fast";

  const [taskView, setTaskView] = useState<"summary" | "report" | "room" | "branches">("summary");
  const [readingRequest, setReadingRequest] = useState(0);
  const [focusRequest, setFocusRequest] = useState<{ id: string; sequence: number } | null>(null);
  useEffect(() => { setTaskOpen(false); setTaskView("summary"); setPendingOpen(true); setFocusRequest(null); }, [bookId]);
  const chapterVisible = activeType === "chapter_write" && chapterNo !== null && !viewingGraph && !plannedChapter;
  const chapterText = chapterVisible
    ? (activeState === "running" || activeState === "failed") && creationPreview && creationPreview.bookId === bookId && creationPreview.stepId === activeStep?.id
      ? previewText(creationPreview.text, creationPreview.structured)
      : truthChapter?.content ?? stepContent
    : "";
  // 展示与检测标注用正文体：书稿第一行是 markdown 章题，与舞台标题重复；编辑保存仍用全文。
  const chapterDisplayText = chapterText.replace(/^\s*#[^\n]*\n/u, "");
  const detection = useDeAiPanel({ content: chapterText, source: "chapter", sourceKey: chapterVisible ? editKey : "",
    sourceLabel: chapterVisible ? `第 ${chapterNo} 章${truthChapter?.title ? ` · ${truthChapter.title}` : ""}` : "请选择已写章节" });
  const annotations = useMemo(() => detection.result && !detection.stale && editing?.key !== editKey
    ? layoutAnnotations(chapterDisplayText, buildTianAnnotations(detection.result, chapterDisplayText)).flatMap(piece => piece.annotation ? [piece.annotation] : [])
    : [], [detection.result, detection.stale, chapterDisplayText, editing?.key, editKey]);
  const locatableIds = useMemo(() => new Set(annotations.map(annotation => annotation.id)), [annotations]);
  useEffect(() => { setFocusRequest(null); }, [editKey]);
  const chapterDetection = {
    annotations, loading: detection.loading, busy: detection.busy || detection.membership.loading || editing?.key === editKey,
    ready: !!detection.result, stale: detection.stale, focusRequest, defaultExpanded: true, toolbarTarget: chapterToolbar,
    onDetect: () => {
      setTaskView("report"); setTaskAnchor(taskButtonRef.current); setTaskOpen(true);
      if (!detection.result || detection.stale) void detection.handleDetect();
    },
    ...(chapterVisible && chapterText && activeState !== "running" && activeState !== "failed" && editing?.key !== editKey ? {
      onEdit: () => setEditing({ key: editKey, text: chapterText, saving: false, error: "" }), editDisabled: chatBusy || busy,
    } : {}),
  };
  const locateAnnotation = (id: string) => {
    setTaskOpen(false);
    setFocusRequest(previous => ({ id, sequence: (previous?.sequence ?? 0) + 1 }));
    setReadingRequest(value => value + 1);
  };

  /*
   * 状态位随附的动作：运行中→暂停、已暂停→继续、失败→重试。
   * 状态和动作长在同一个控件上——原来状态在顶栏、暂停藏在任务详情里、
   * 继续又在右栏横幅，三处管的是同一件事。
   */
  const canPauseTask = Boolean(!preBook && snapshot && isLoopRunning(snapshot.status) && bookId && loopId);
  const taskChipAction = !preBook && snapshot?.status === "paused"
    ? { key: "resume" as const, label: "继续", icon: <Play size={12} />, run: () => void retryFailed() }
    : loopFailed
      ? { key: "retry" as const, label: "重试", icon: <RotateCcw size={12} />, run: () => void (preBook ? retryDraft() : retryFailed()) }
      : canPauseTask
        ? {
          key: "pause" as const, label: "暂停", icon: <Pause size={12} />,
          run: () => {
            if (!bookId || !loopId) return;
            setBusy(true);
            void conversation.action("pause").then(() => refresh()).catch((e) => setError(String(e))).finally(() => setBusy(false));
          },
        }
        : null;

  const pendingReviews = roomPending && roomPending.bookId === bookId ? roomPending.reviews : [];
  const currentTaskLabel = snapshot?.currentStepId
    ? chapterNumberOf(snapshot.currentStepId)
      ? `第 ${chapterNumberOf(snapshot.currentStepId)} 章`
      : creationStepLabel(snapshot.currentStepId)
    : "意图卡";
  const currentReview: WorkbenchReviewAction | undefined = preBook ? intentReview
    : snapshot?.status === "awaiting_review" && snapshot.currentStepId ? {
      label: currentTaskLabel,
      disabled: !canAct || viewingGraph || !!plannedChapter,
      onConfirm: () => { void act("confirm"); },
    } : undefined;
  const pendingCount = (currentReview ? 1 : 0) + pendingReviews.length;
  const viewCurrentReview = () => { setViewing(null); setViewingGraph(false); setPlannedChapterNumber(null); setReadingRequest(value => value + 1); setTaskOpen(false); };
  /* 草稿期没有编排当前步可回，这个按钮点了只是空转，不渲染。 */
  const returnToReview = !preBook && (!isCurrent || viewingGraph || plannedChapter)
    ? <Button size="sm" variant="secondary" onClick={viewCurrentReview}>{currentReview ? `回到待审${snapshot?.steps.find(step => step.id === snapshot.currentStepId)?.type === "chapter_write" ? "正文" : "内容"}` : "回到当前步"}</Button>
    : null;
  const openTaskDetail = (view: "room" | "branches", anchor: HTMLElement) => { setTaskAnchor(anchor); setTaskView(view); setTaskOpen(true); };
  const needsAdoption = !preBook && lastUpdated && !snapshot && !loopId;
  const reviewKey = `${bookId ?? "intent"}:${loopId ?? "draft"}:${snapshot?.currentStepId ?? "intent"}`;
  pendingKeys.current = [...(currentReview ? [reviewKey] : []), ...pendingReviews.map(review => `${bookId}:room:${review.id}`)];
  const taskButton = (mobile = false) => <button type="button" ref={mobile ? undefined : taskButtonRef}
    className={`wb-task-entry${mobile ? " is-mobile" : ""}${pendingCount ? " has-pending" : ""}${statusNeedsAttention ? " is-error" : ""}`}
    aria-haspopup="dialog" aria-controls="wb-task-panel" aria-expanded={taskOpen}
    onClick={event => { setTaskAnchor(event.currentTarget); setTaskView("summary"); if (taskOpen) closeTask(); else setTaskOpen(true); }}>
    <ListChecks size={16} />任务 <span role="status" aria-live="polite">{pendingCount ? `待确认 ${pendingCount} 项` : taskStatusLabel}</span>
  </button>;
  const creationSettingsOpen = !!bookId && creationSettingsBook === bookId;
  const toggleCreationSettings = () => setCreationSettingsBook(bookId && !creationSettingsOpen ? bookId : null);
  const creationSettingsButton = bookId && !preBook && <AgentConfigurationToggle label="创作设置"
    open={creationSettingsOpen} controls={creationSettingsId} onToggle={toggleCreationSettings} />;
  const renderCreationSettings = (simulationFields?: ReactNode) => bookId && !preBook && creationSettingsOpen && <BookCreationSettings
    key={bookId} bookId={bookId} id={simulationFields === undefined ? creationSettingsId : undefined}
    thinking={bookThinking} thinkingAlwaysOn={composer.selected?.thinkingAlwaysOn}
    autoRun={autoRun} autoRunBusy={autoRunBook !== bookId || autoRunBusy} autoRunError={autoRunError}
    onAutoRunChange={toggleAutoRun} simulationFields={simulationFields}
    onClose={() => setCreationSettingsBook(openBook => openBook === bookId ? null : openBook)} />;

  return (
    <div className="wb">
      <BlockWallBackground />
      {/* ── 顶部步骤轨 ── */}
      <header className="wb-top">
        <WorkflowStageRail stages={CREATION_LOOP_STEP_TYPES.map(type => ({ id: type,label: CREATION_STEP_LABELS_ZH[type],subtitle: CREATION_STEP_SUBTITLES[type],state: stateOf(type),selected: activeType === type }))}
          onSelect={type => setViewing(byType.get(type as CreationLoopStepType)?.id ?? null)} />
        <div className="wb-top-right">
          <BookSyncStatus bookId={panelsBook} />
          {/* 引擎是书的属性，任务状态统一由中间工具区或手机助手栏头的任务入口呈现。 */}
          {fastEngine && (
            <span className="wb-engine-tag tip">
              直出
              <span className="tipbox" role="tooltip">
                <b>直出 · 快速直出</b>
                本书为快速直出模式：六师直接完成各步创作，不调用天衍世界推演。
              </span>
            </span>
          )}
          {preBook && <select aria-label="创作引擎" value={routeStrategy} disabled={draftPhase === "creating"} onChange={(e) => setRouteStrategy(e.target.value as "fast" | "simulate")}>
            <option value="fast">快速直出</option>
            <option value="simulate" disabled={!canSimulate}>世界模拟 · 会员</option>
          </select>}
          <span className="wb-progress">{doneCount} / 6</span>
          {bookId && <TheaterMasks to={`/conversation/${bookId}`} />}
        </div>
      </header>

      <DeconstructionLayout variant="workbench" assistantRequest={assistantRequest} readingRequest={readingRequest}
        assistantLabel="助手" contentKey={`${bookId}:${activeStep?.id}:${viewingGraph}:${viewingSetting}`}>
        {panelToggles => <>
        <CastPanel
          headerActions={panelToggles.left}
          simulationEnabled={simulation.settings?.enabled !== false && (strategy === "simulate" || (strategy === null && hasSim))}
          bookTitle={bookTitle}
          stepsDone={doneCount}
          stateOf={castStateOf}
          attemptOf={attemptOf}
          activeType={activeType}
          activeStepId={plannedChapter ? `chapter_write-${plannedChapter.number}` : activeStep?.id ?? null}
          onPick={(t) => setViewing(byType.get(t)?.id ?? null)}
          chapters={castChapters}
          onPickChapter={(stepId) => {
            const step = snapshot?.steps.find(s => s.id === stepId);
            if (step?.output || (step && step.status !== "pending")) setViewing(stepId);
            else { setViewingGraph(false); setPlannedChapterNumber(chapterNumberOf(stepId)); }
          }}
          settingsNavigation={bookId && <BookSettingsNavigation agents={settings.agents} loading={settings.loading} error={settings.error} hasMore={settings.hasMore}
            selected={viewingGraph ? viewingSetting ?? "relations" : null} onRetry={settings.reload}
            onSelect={kind => { setViewingSetting(kind === "relations" ? null : kind); setViewingGraph(true); setReadingRequest(value => value + 1); }} />}
          {...(bookId ? { graphHref: `/workbench/${encodeURIComponent(bookId)}/graph` } : {})}
          onOpenGraph={() => { setViewingSetting(null); setViewingGraph(true); setReadingRequest(value => value + 1); }}
          viewingGraph={viewingGraph && !viewingSetting}
          viewingSettings={viewingGraph && !!viewingSetting}
        />

        {viewingGraph && (
          <main className="wb-stage wb-graph-stage">
            <div className="wb-stage-actions">{returnToReview}{taskButton()}</div>
            {viewingSetting ? <BookSettingsStage key={viewingSetting} kind={viewingSetting} agents={settings.agents} loading={settings.loading} error={settings.error} hasMore={settings.hasMore} onLoadMore={settings.loadMore} onRetry={settings.reload} />
              : <WorkbenchGraphPage onBack={() => setViewingGraph(false)} />}
          </main>
        )}
        {!viewingGraph && plannedChapter && (
          <main className="wb-stage">
            <div className="wb-stage-head">
              <div><h1 className="wb-stage-title">第 {plannedChapter.number} 章 · {plannedChapter.title}</h1><div className="wb-stage-sub">目录已保存 · 待写正文</div></div>
              <div className="wb-stage-actions">{returnToReview}{creationSettingsButton}{taskButton()}</div>
            </div>
            {renderCreationSettings()}
            <section className="wb-chapter-note"><header className="wb-chapter-note-head">章节摘要</header><div className="wb-chapter-note-body">{plannedChapter.summary || "本章尚未生成摘要"}</div></section>
            {plannedChapter.hook && <section className="wb-chapter-note is-end"><header className="wb-chapter-note-head">章尾钩子</header><div className="wb-chapter-note-body">{plannedChapter.hook}</div></section>}
          </main>
        )}
        <main className={`wb-stage${activeType === "chapter_write" ? " is-chapter" : ""}${!isCurrent ? " is-history" : ""}`} ref={stageScroll.ref} onScroll={stageScroll.onScroll} style={viewingGraph || plannedChapter ? { display: "none" } : undefined}>
          {!!activeStep?.output?.restoredFromFiles && <div className="wb-task-status">来自已有档案 · 原稿保留，未重新生成</div>}
          <div className="wb-stage-head">
            <div>
              <h1 className="wb-stage-title">
                {activeType === "chapter_write" && chapterNo ? `第 ${chapterNo} 章${truthChapter?.title ? ` · ${truthChapter.title}` : " · 章节正文"}` : CREATION_STEP_LABELS_ZH[activeType]}
              </h1>
              <div className="wb-stage-sub">
                {activeType === "chapter_write" ? isCurrent && workflowBusy ? activitySummary(activeActivity, true) : "章节正文" : `${CREATION_STEP_SUBTITLES[activeType]} · ${STEP_AUTHOR[activeType]}执笔`}
              </div>
            </div>
            <div className="wb-stage-actions">
              {returnToReview}{!viewingGraph && !plannedChapter && !showSimulationPanel && creationSettingsButton}{taskButton()}
              {(activeType !== "chapter_write" || !isCurrent) && <StepBadge state={activeState} label={activeStep?.status === "paused" ? "已暂停" : preBook && draftPhase === "clarifying" ? "待补充方向" : undefined} />}
              {/* 正文操作（编辑/收起/检测）与任务入口同排：头部单行，不再占第二行空白。 */}
              <div className="wb-chapter-toolbar" ref={setChapterToolbar} />
            </div>
          </div>
          {!viewingGraph && !plannedChapter && !showSimulationPanel && renderCreationSettings()}

          {showSimulationPanel && !viewingGraph && !plannedChapter && (
            <SimulationPanel key={`${bookId}:${activeType}`} stage={simConfigStage} label={CREATION_STEP_LABELS_ZH[activeType]}
              runs={visibleRuns} running={activeState === "running" && isCurrent} compact={hasCurrentPreview || activeState !== "running"}
              settings={simulation.settings} saving={simulation.saving} error={simulation.error || historyError || ""} onSave={simulation.save} onReload={() => { void simulation.reload(); setSimTick(t => t+1); }}
              creationSettings={{ open: creationSettingsOpen, onToggle: toggleCreationSettings, render: renderCreationSettings }} />
          )}

          {stageScroll.paused && <button className="wb-follow-output" onClick={stageScroll.resume}>↓ 回到最新输出</button>}
          {hasVisibleLegacyOutlineDraft && outlinePreview && (
            <details className="so-block" open={snapshot?.status === "paused" || undefined}>
              <summary>{outlineProgressLabel(outlinePreview)}{snapshot?.status === "paused" ? " · 已暂停，继续时补齐未完成项" : ""}</summary>
              <div className="so-block-body">{outlinePreview.text}</div>
            </details>
          )}
          {preBook ? (
            <IntentDraftStage
              ref={draftRef}
              restoredSessionId={conversation.sessionId}
              instruction={instruction}
              initialInput={routeState?.initialInput}
              strategy={routeStrategy}
              // 工作台就是「每步停下确认」的界面；自动运行走 /auto 那一页。
              approvalPolicy="review"
              // 这一页就是引导模式，书按引导记——作品库据此显示标签并决定点进去去哪。
              creationMode="guided"
              onPhase={setDraftPhase}
              onReviewChange={setIntentReview}
              selectedReferences={intentSummoned.caps}
              referenceSelection={conversation.input?.bookContext?.actionPayload?.selectingReferences === true}
              onPrepareReferences={() => conversation.setBookContext({ ...conversation.input?.bookContext, sessionKind: "book-create", approvalPolicy: "review", creationMode: "guided",
                actionPayload: { ...conversation.input?.bookContext?.actionPayload, intentDraftMode: "mixed", selectingReferences: true } })}
              onToggleReference={(reference, checked) => {
                if (conversation.addCapabilities(checked ? [reference] : [], checked ? [] : [reference]))
                  conversation.setBookContext({ ...conversation.input?.bookContext, sessionKind: "book-create", approvalPolicy: "review", creationMode: "guided", actionPayload: { ...conversation.input?.bookContext?.actionPayload, intentDraftMode: "mixed", selectingReferences: true } });
              }}
              onGenerateReferences={async () => {
                conversation.setBookContext({ ...conversation.input?.bookContext, sessionKind: "book-create", approvalPolicy: "review", creationMode: "guided", actionPayload: { ...conversation.input?.bookContext?.actionPayload, intentDraftMode: "mixed", selectingReferences: false } });
                const sent = await copilotRef.current?.chooseIntentOption({ label: "融合", mode: "mixed", text: "按当前选定的母本与专家团资料生成意图卡。按需先查目录、再读取设定、大纲、人物与章节；保留所有所选参考作品，作为新书后续创作的生产资料。未另选时仅用当前母本。" });
                if (!sent) conversation.setBookContext({ ...conversation.input?.bookContext, sessionKind: "book-create", actionPayload: { ...conversation.input?.bookContext?.actionPayload, intentDraftMode: "mixed", selectingReferences: true } });
              }}
              sourceCount={intentSourceCount}
              externalConversation onRetryMessage={() => conversation.sendText(conversation.input?.text ?? "")}
              onChooseOption={(option) => { void copilotRef.current?.chooseIntentOption(option); }}
              onCreated={(id) => {
                // 拿到真 bookId 才进工作台；replace 避免回退又落回建书页
                navigate(`/workbench/${encodeURIComponent(id)}`, {
                  replace: true,
                  state: { strategy: routeStrategy },
                });
              }}
            />
          ) : activeState === "running" || (isCurrent && snapshot?.status === "paused" && hasCurrentPreview && activeState !== "done" && activeState !== "review") ? (
            <>
              {writingThought && <ThinkingOutput text={writingThought} />}
              {!writingThought && !hasCurrentPreview && visibleRuns.length === 0 && <RunningPanel type={activeType} governance={governance} />}
              {!writingThought && creationPreview?.bookId === bookId && creationPreview.stepId === activeStep?.id && <GenerationPreview preview={creationPreview} label={snapshot?.status === "paused" ? "已暂停" : activeActivity && activeType === "chapter_write" ? activitySummary(activeActivity, workflowBusy) : undefined} />}
            </>
          ) : activeState === "failed" ? (
            <WorkflowError error={activeStep?.error || "未知错误"} title={`${CREATION_STEP_LABELS_ZH[activeType]}失败${activeStep?.attempt ? ` · 第 ${activeStep.attempt} 次尝试` : ""}`}>
                {creationPreview?.bookId === bookId && creationPreview.stepId === activeStep?.id && <details><summary>查看本次已产出内容（创作步骤尚未完成）</summary>{activeType === "chapter_write" ? <StepOutput key={creationPreview.requestId} type="chapter_write" output={{content:previewText(creationPreview.text, creationPreview.structured)}} chapterDetection={chapterDetection} /> : <div className="so-block-body">{previewText(creationPreview.text, creationPreview.structured)}</div>}</details>}
                <div className="wb-failed-actions">
                  <ModelPicker
                    compact models={composer.models} selected={composer.selected ?? null}
                    onChange={composer.selectModel} disabled={busy || chatBusy || workflowBusy}
                    notice={composer.modelNotice} loading={composer.modelsLoading} onLoadModels={composer.loadModels}
                    thinkingControl={bookThinking}
                  />
                  <Button
                    size="sm"
                    className="wb-foot-action is-warn wb-failed-retry"
                    onClick={() => void retryFailed()}
                    disabled={busy || chatBusy || workflowBusy}
                  >
                    {busy ? <Loader2 size={14} className="spin" /> : <RotateCcw size={14} />}
                    重新生成
                  </Button>
                </div>
            </WorkflowError>
          ) : (
            <>
              {editing?.key === editKey && chapterNo !== null && bookId && (
                <div className="wb-edit-panel">
                  <textarea value={editing.text} disabled={editing.saving} onChange={event => setEditing({ ...editing, text: event.target.value })} spellCheck={false} />
                  {editing.error && <div className="wb-edit-error" role="alert">{editing.error}</div>}
                  <div className="wb-edit-actions">
                    <Button size="sm" variant="secondary" className="wb-foot-action" disabled={editing.saving || !editing.text.trim()} onClick={() => {
                      setEditing({ ...editing, saving: true, error: "" });
                      void saveChapterText(bookId, chapterNo, editing.text)
                        .then(() => { setEditing(null); setChapterTick(tick => tick + 1); reloadCatalog(); })
                        .catch(e => setEditing(current => current && { ...current, saving: false, error: e instanceof Error ? e.message : "保存失败" }));
                    }}>{editing.saving ? "保存中…" : "保存并覆盖本章"}</Button>
                    <Button size="sm" variant="secondary" className="wb-foot-action" disabled={editing.saving} onClick={() => setEditing(null)}>取消</Button>
                    <span className="wb-edit-hint">保存后直接覆盖并生效本章正文；已写好的后续章节不受影响。</span>
                  </div>
                </div>
              )}
              {revisedChapter && <div className="wb-revised-note" role="status">
                本章在成文之后已修订。下方显示最新正文{revisedChapter.title ? `（${revisedChapter.title}）` : ""}。
              </div>}
              {chapterIndexMeta?.summary && <section className="wb-chapter-note"><header className="wb-chapter-note-head">章节摘要</header><div className="wb-chapter-note-body">{chapterIndexMeta.summary}</div></section>}
              {(!hasVisibleLegacyOutlineDraft || (activeStep?.output && Object.keys(activeStep.output).length > 0)) && <StepOutput key={`${bookId}:${activeStep?.id}`} type={activeType} output={truthChapter && activeStep?.output
                ? { ...activeStep.output, content: chapterDisplayText || truthChapter.content, ...(truthChapter.wordCount !== null ? { wordCount: truthChapter.wordCount } : {}), ...(truthChapter.title ? { title: truthChapter.title } : {}) }
                : activeStep?.output ?? null} roleIndex={roleIndex} chapterDetection={chapterDetection} detailsTarget={activeType === "chapter_write" ? chapterDetails : undefined} />}
              {chapterIndexMeta?.hook && <section className="wb-chapter-note is-end"><header className="wb-chapter-note-head">章尾钩子</header><div className="wb-chapter-note-body">{chapterIndexMeta.hook}</div></section>}
            </>
          )}

          {activeStep?.reviewFeedback && (
            <div className="wb-feedback-echo">
              <RotateCcw size={12} /> 上次重铸要求：{activeStep.reviewFeedback}
            </div>
          )}
        </main>

        <aside className="cop wb-assistance">
        <PortraitProvider agents={expertPortraits?.owner === portraitOwner ? expertPortraits?.agents ?? [] : []}>
        <CopilotPanel
          ref={copilotRef}
          conversation={conversation}
          composerOptions={preBook ? { strategy: routeStrategy, bookContext: { sessionKind: "book-create", approvalPolicy: "review", creationMode: "guided", brainstormCardId: routeState?.initialInput?.brainstormCardId },
            transport: { key: `workbench:book-create:${draftId}`, retainSession: true, createSession: async () => { if (!draftRef.current) throw new Error("意图卡尚未连接"); return draftRef.current.ensureSession(); }, prepareSession: async (id, signal) => { await adoptGeneralSession(id, signal); },
              submit: async input => { if (!draftRef.current) throw new Error("意图卡尚未连接"); return draftRef.current.sendMessage(input); } },
            initialMessage: routeState?.initialInput ?? { text: instruction, files: [] }, autoSendInitial: true,
          } : { bookContext: { sessionKind: "book" }, thinkingControl: bookThinking, ...(bookId && chapterNo ? { artifactScope: { kind: "novel_chapter", bookId, chapterNumber: chapterNo } } : {}) }}
          reviewDisabled={!canAct || viewingGraph || !!plannedChapter || editing?.key === editKey}
          onView={viewCurrentReview}
          headerActions={<>{taskButton(true)}{panelToggles.right}</>}
          reviewAction={preBook && currentReview ? { ...currentReview, disabled: currentReview.disabled || busy || chatBusy || workflowBusy } : undefined}
          taskActions={(preBook && currentReview && taskChipAction) || pendingReviews.length > 0 || needsAdoption ? <div className="cop-confirmations" aria-label="待你处理">
            {pendingReviews.map(review => <div className="cop-room-review" key={review.id}><strong>{review.label} · {review.status === "voting" ? "待表决" : "异议窗口"}</strong><Button size="sm" variant="secondary" onClick={event => openTaskDetail("room", event.currentTarget)}>查看评审</Button></div>)}
            {preBook && taskChipAction && <Button size="sm" disabled={busy || chatBusy}
              className={taskChipAction.key === "pause" ? "wb-runbtn is-pause" : taskChipAction.key === "resume" ? "wb-runbtn is-resume" : "wb-runbtn is-retry"}
              onClick={taskChipAction.run}>
              {taskChipAction.key === "pause" && <span className="wb-runbtn-spin" aria-hidden />}
              {taskChipAction.icon}{taskChipAction.label}当前任务
            </Button>}
            {needsAdoption && <Button size="sm" variant="secondary" disabled={busy || chatBusy} onClick={() => void adoptBook()}>{busy ? "正在接续…" : "接续已有档案"}</Button>}
          </div> : undefined}
          toolbarActions={bookId && <>
            <button type="button" className="cop-qk" title="多人共创时的评审与异议都在这里" onClick={event => openTaskDetail("room", event.currentTarget)}>编剧室 · 多人评审</button>
            <button type="button" className="cop-qk" title="不同意正史走向？从最新一章拉一条支线自己写，写好可申请并入" onClick={event => openTaskDetail("branches", event.currentTarget)}>拉一条支线</button>
            <button type="button" className="cop-qk" title="重新拉取本书的最新状态；界面数据看着不对时点它" onClick={() => { reloadCatalog(); void refresh().catch(() => undefined); bumpSim(); }}>刷新进度</button>
            {canRegenerate && !loopFailed && <button type="button" className="cop-qk" disabled={busy || chatBusy} title="不改动要求，重新生成本步" onClick={() => { if (activeStep) void regenerate(activeStep.id); }}>原样重跑本步</button>}
          </>}
          notice={<>
            {panelsBook && <Fragment key={JSON.stringify([portraitOwner, panelsBook])}>
              <StyleAssetPicker bookId={panelsBook} />
              <SourceInheritanceNotice bookId={panelsBook} />
            </Fragment>}
            {[error, syncError, historyError].filter(Boolean).map((message, index) => <div className="wb-chat-error" role="alert" key={index}>{message}</div>)}
            {!preBook && !connected && lastUpdated && <div className="cop-hint" role="status">正在重连，任务状态待同步</div>}
          </>}
          onSourceCountChange={preBook ? setIntentSourceCount : undefined}
          onSummonedChange={preBook ? setIntentSummoned : undefined}
          initialSummoned={preBook ? routeState?.initialInput?.summoned : undefined}

          liveMessage={workflowBusy
            ? creationPreview && creationPreview.stepId === snapshot?.currentStepId
                ? `${currentActivity ? activitySummary(currentActivity, true) : creationPreview.label || "正在生成内容"} · 已输出 ${previewText(creationPreview.text, creationPreview.structured).length} 字`
                : currentActivity ? activitySummary(currentActivity, true)
                : `正在执行${snapshot?.currentStepId ? creationStepLabel(snapshot.currentStepId) : "创作任务"}`
            : snapshot?.status === "failed" ? "本步执行中断，已产出内容保留"
            : snapshot?.status === "paused" ? "任务已暂停，已有内容保留" : undefined}
          progress={chapterTask ? progress : withWorkflowProgress(progress, snapshot)}
          {...(bookId ? { graphId: bookId } : {})}
          author={STEP_AUTHOR[activeType]}
          {...(bookId ? { autoRun, onAutoRunChange: toggleAutoRun, autoRunDisabled: preBook || autoRunBook !== bookId || autoRunBusy } : {})}
          hint={
            preBook
              ? draftPhase === "ready" ? "意图卡已整理好。可以在中间选择书名并确认，也可以在这里继续提出调整。" : "在这里回答规划师，也可以补充想保留或想改变的设定。"
              : workflowBusy
                ? "创作任务正在执行，下面会持续更新进展；完成或暂停后可发送新指令。"
              : chatBusy
                ? "正在与你讨论，当前审阅进度已保存；可以随时停止本轮回复。"
              : snapshot?.status === "failed"
                ? `当前任务：${snapshot.currentStepId ? creationStepLabel(snapshot.currentStepId) : "创作"}。${summarizeWorkflowError(snapshot.steps.find(step => step.id === snapshot.currentStepId)?.error || "执行失败")}下方对话保留历史记录，以当前任务状态为准。`
              : canAct
              ? "可以先讨论本步的内容。写好修改要求后，点「按输入框要求重写本步」，生成完再审阅。"
              : canRegenerate
                ? isCurrent
                  ? "本步失败了——说要改什么，会带着要求重试；想原样重跑就点「重新生成」。"
                  : `这一步已确认，但仍可回改：你说的要求会作为「${regenLabel}」的依据，只重跑这一步，后面的章节不作废。`
                : isCurrent
                  ? "可以在这里讨论创作，待本步生成完成后再提交重写。"
                  : "可以讨论后续构思；重写要等这一步有了产出。"
          }

          quickActions={QUICK_ACTIONS[activeType] ?? DEFAULT_QUICK_ACTIONS}
          {...((canAct && (!activeStep?.output?.restoredFromFiles || !!activeStep?.output?.priorChapterPlan)) || canRegenerate ? { onRewrite: rewriteWithFeedback } : {})}
        />
        </PortraitProvider>

        </aside>
        </>}
      </DeconstructionLayout>
      <WorkbenchTaskPanel open={taskOpen} anchor={taskAnchor} onClose={closeTask} report={taskView !== "summary"} title={taskView === "room" ? "编剧室" : taskView === "branches" ? "支线" : undefined}>
        <div className="wb-task-summary-content" hidden={taskView !== "summary"}>
          <div className="wb-task-summary"><strong>{bookTitle}</strong><span>{taskStatusLabel} · {currentTaskLabel}</span></div>
          <details className="wb-pending-list" open={pendingOpen} onToggle={event => setPendingOpen(event.currentTarget.open)}>
            <summary>待你处理 <span role="status" aria-live="polite">{pendingCount} 项</span></summary>
            {pendingCount ? <ul>
              {currentReview && <li>{!seenPending.includes(reviewKey) && <span className="wb-pending-new">新</span>}<strong>待你审阅 · {currentReview.label}</strong>
                {error && <p className="wb-chat-error" role="alert">{error}</p>}
              </li>}
              {pendingReviews.map(review => <li key={review.id}>{!seenPending.includes(`${bookId}:room:${review.id}`) && <span className="wb-pending-new">新</span>}<strong>{review.label}</strong><span>{review.status === "voting" ? "待表决" : "异议窗口"}</span></li>)}
            </ul> : <p>暂无待你处理</p>}
          </details>
          {!preBook && activeType === "chapter_write" && <details className="wb-task-details wb-chapter-details" key={`${bookId}:${activeStep?.id}`}>
            <summary>第 {chapterNo ?? "—"} 章 · 执行与产出</summary>
            <div className="wb-task-details-body">
              <ExecutionLog lines={execLines} running={isCurrent && workflowBusy} />
              {activeState === "running" || !activeStep?.output ? <ChapterActivity activity={activeActivity} running={isCurrent && workflowBusy} chapter={chapterNo} error={activeStep?.error ?? undefined} status={isCurrent ? snapshot?.status : activeStep?.status} variant="chat" /> : <>
                <ChapterProcessCard strategy={strategy} step={activeStep} meta={chapterMeta} simRounds={visibleRoundCount} />
                <details className="wb-execution-log"><summary>阶段执行记录</summary><ChapterActivity activity={activeActivity} running={isCurrent && workflowBusy} chapter={chapterNo} error={activeStep.error ?? undefined} status={isCurrent ? snapshot?.status : activeStep.status} variant="chat" /></details>
              </>}
              {/* 场景预演记录不在这里：正文区（wb-stage）下方全量展示，弹窗只留跳转锚点。 */}
              {simConfigStage && visibleRuns.length > 0 && (
                <button type="button" className="wb-simjump" onClick={jumpToSimFeed}>
                  查看{activeState === "running" && !hasCurrentPreview ? "预演直播" : "预演记录"} →
                </button>
              )}
              <div ref={setChapterDetails} />
            </div>
          </details>}
          <details className="wb-task-details"><summary>{activeType === "chapter_write" ? "同步与引擎信息" : "六师执行详情"}</summary>
<div className="wb-task-details-body">
              <p>{preBook ? "确认意图卡后开始建书，再逐步生成世界观、大纲与正文。" : CREATION_STEP_INPUTS[activeType]}</p>
              {/* 引擎实况：档位与仿真是否真的跑了——比标称的轮次更重要 */}
              {strategy === "fast" && (
                <div className="wb-degraded">
                  快速直出：六师正常完成各步创作，不调用天衍仿真。
                </div>
              )}
              {/* 天衍是「延后」执行的：意图卡阶段不跑，世界观确认后才跑本体/建图/画像。
                  所以前两步没有产物是正常的，从大纲开始没有才是真问题（后端会硬失败）。 */}
              {strategy === "simulate" && !hasSim && (
                pendingSim ? (
                  <div className="wb-pending-sim">
                    天衍推演将在<b>世界观确认后</b>运行（本体 → 建图 → 智能体画像 → 舆情推演），
                    之后的大纲/卷纲/正文都会消费它的产出。
                  </div>
                ) : (
                  <div className="wb-degraded">
                    这本书没有推演产物（缺 simDir / graphId），而仿真编排<b>要求仿真必达</b>，
                    后端会在大纲步直接失败而不是降级。通常是建书时知识图谱不可用所致。
                  </div>
                )
              )}

              {[error, syncError, historyError].map((message, index) => message && (
                <div className="wb-error" key={index}>
                  <AlertCircle size={14} /> {message}
                </div>
              ))}

              {!preBook && lastUpdated && !snapshot && !loopId && (
                <div className="wb-degraded">
                  已有档案与章节尚未接入工作台。接续后保留原稿，从当前进度继续。
                </div>
              )}
              {!preBook && (
                <div className="wb-task-status" role="status">
                  <span>{!snapshot ? lastUpdated ? loopId ? "编排已登记，等待步骤开始" : "已读取：旧作品无分步记录" : "正在读取创作进度" : connected ? "进度已连接" : "正在重连，后台任务状态待同步"}</span>
                  {executionModel && <span>当前任务模型：{executionModel}</span>}
                  {lastUpdated && <span>最近同步 {new Date(lastUpdated).toLocaleTimeString()}</span>}
                </div>
              )}
            </div>
          </details>
          {bookId && <div className="wb-task-report-entry">检测报告 · {detection.loading ? "检测中" : detection.stale ? "待更新" : detection.result ? "已就绪" : "未检测"}</div>}
            {snapshot?.status === "succeeded" && <div className="cop-hint">本次创作已完成。</div>}
            {snapshot?.status === "cancelled" && <div className="cop-hint">任务已取消。</div>}
        </div>
        <section hidden={taskView !== "room"}>{panelsBook && <WritersRoomPanel key={panelsBook} bookId={panelsBook} refreshKey={roomRevision} onPendingChange={onRoomPending} />}</section>
        <section hidden={taskView !== "branches"}>{bookId && taskOpen && taskView === "branches" && <BranchesPanel key={bookId} bookId={bookId} canWrite refreshKey={`${snapshot?.status}:${snapshot?.currentStepId}`} />}</section>
        <section key={chapterVisible ? editKey : "no-chapter"} id="wb-report-panel" className="wb-chapter-report" hidden={taskView !== "report"}>
          <button type="button" className="wb-report-back" onClick={() => setTaskView("summary")}>返回任务摘要</button>
          <button type="button" className="wb-report-back" onClick={() => { setTaskOpen(false); setReadingRequest(value => value + 1); }}>返回正文</button>
          <DeAiPanelView controller={detection} chapter onLocate={locateAnnotation} locatableIds={locatableIds} />
        </section>
      </WorkbenchTaskPanel>
    </div>
  );
}

/** 每步的快捷改写要求——都会走 reject+feedback。 */
const DEFAULT_QUICK_ACTIONS = ["整步重铸", "更具体一些", "检查与上一步的冲突"];
const QUICK_ACTIONS: Readonly<Partial<Record<CreationLoopStepType, ReadonlyArray<string>>>> = {
  intent: ["换个更抓人的方向", "冲突再尖锐一点", "换个书名"],
  worldview: ["法则再狠一点", "补上势力之间的制衡", "红线写具体，别空泛"],
  title_synopsis: ["简介再有钩子", "换一批候选书名"],
  outline: ["压缩前期节奏", "把伏笔埋得更早", "卷与卷之间的张力递进"],
  chapter_plan: ["本卷章数压缩", "每章加一个钩子", "补上镜头外事件"],
  chapter_write: ["对白多一点", "节奏再快", "结尾钩子再重"],
};

/* ── 状态徽章 ── */
function StepBadge({ state, label: overrideLabel }: { readonly state: StepState; readonly label?: string }) {
  const map: Record<StepState, [string, string]> = {
    idle: ["未开始", "idle"],
    running: ["生成中", "running"],
    review: ["待确认", "review"],
    done: ["已确认", "done"],
    failed: ["失败", "failed"],
  };
  const [label, cls] = map[state];
  return <span className={`wb-badge is-${cls}`}>{overrideLabel ?? label}</span>;
}

/* ── 生成中：说明这一步正在做什么，而不是干转菊花 ── */
function RunningPanel({
  type, governance,
}: { readonly type: CreationLoopStepType; readonly governance: string | null }) {
  return (
    <div className="wb-running">
      <Loader2 size={22} className="spin" />
      <div className="wb-running-title">{CREATION_STEP_LABELS_ZH[type]} 生成中</div>
      <div className="wb-running-sub">
        {governance ?? "正在生成本步内容，完成后会停下来供你审阅。"}
      </div>
    </div>
  );
}

/* ── 仿真直播流：参与者 + 逐轮对话（数据来自 tianyan_dialogue 会话消息） ── */
/** 智能体名可能带描述后缀（"名称：描述"）——显示短名，全名放 title。 */
/* ── 章节过程卡：每一「师」干什么、产出什么——全部取真实数据 ──
   数据源：步骤产出（字数/智能体同步/用量）、章节索引（审计问题/字数警告/摘要/钩子）、
   仿真直播（预演轮数）、步骤尝试次数与重铸意见。 */
function ChapterProcessCard({
  step, meta, simRounds, strategy,
}: {
  readonly step: WorkflowStepSnapshot;
  readonly meta: ChapterSummary | null;
  readonly simRounds: number;
  readonly strategy: "fast" | "simulate" | null;
}) {
  const output = (step.output ?? {}) as Record<string, unknown>;
  const wordCount = typeof output.wordCount === "number" ? output.wordCount : null;
  const tokens = step.usage?.tokens;
  const agentSync = (output.agentSync ?? null) as { ok?: unknown; error?: unknown } | null;
  const graphSync = (output.graphSync ?? null) as { ok?: unknown; error?: unknown } | null;
  const chapterChangesWarnings = Array.isArray(output.chapterChangesWarnings)
    ? output.chapterChangesWarnings.filter((warning): warning is string => typeof warning === "string" && warning.trim().length > 0)
    : [];
  const auditIssues = meta?.auditIssues ?? [];
  const lengthWarnings = meta?.lengthWarnings ?? [];
  const rows: Array<{ emoji: string; name: string; duty: string; result: string; warn?: boolean }> = [
    {
      emoji: "编", name: "场景预演", duty: "本章场景 + 智能体跑几轮仿真，产出素材",
      result: strategy === "fast" ? "快速直出不启用仿真" : simRounds > 0 ? `${simRounds} 轮智能体对话（见正文区下方「场景预演记录」）` : "未运行",
      warn: strategy === "simulate" && simRounds === 0,
    },
    {
      emoji: "写", name: "执笔成文", duty: "按已确认章纲渲染正文",
      result: wordCount !== null
        ? `生成时 ${wordCount.toLocaleString()} 字${tokens ? `，消耗 ${tokens.toLocaleString()} tokens` : ""}`
        : "无产出",
      warn: wordCount === null,
    },
    {
      emoji: "规", name: "规范校验", duty: "字数/长度是否达到目标区间",
      result: !meta
        ? "章节索引无记录"
        : lengthWarnings.length > 0
          ? `${lengthWarnings.length} 处警告：${lengthWarnings[0]}`
          : "未记录篇幅警告（不代表已通过校验）",
      warn: lengthWarnings.length > 0,
    },
    {
      emoji: "审", name: "审校审计", duty: "规则与连续性审计",
      result: !meta
        ? "章节索引无记录"
        : auditIssues.length > 0
          ? `${auditIssues.length} 处问题：${auditIssues[0]}`
          : "未记录审校问题；详细结果见本章执行记录",
      warn: auditIssues.length > 0,
    },
    {
      emoji: "修", name: "修订重铸", duty: "按审校/驳回意见定向重写",
      result: step.attempt > 1
        ? `第 ${step.attempt} 次生成${step.reviewFeedback ? `，依据：${step.reviewFeedback}` : ""}`
        : "首次生成；是否定向修订见执行记录",
    },
    {
      emoji: "变", name: "章变化", duty: "本章变化与缺项提示",
      result: chapterChangesWarnings.length > 0
        ? chapterChangesWarnings.join("；")
        : "未记录章变化警告（不代表已通过校验）",
      warn: chapterChangesWarnings.length > 0,
    },
    {
      emoji: "图", name: "关系同步", duty: "将已返回的结构化关系写入本书图谱",
      result: graphSync?.ok === true
        ? "关系同步已完成"
        : graphSync?.ok === false
          ? `关系同步未完成：${String(graphSync.error ?? "未记录原因")}`
          : "未记录关系同步结果",
      warn: graphSync?.ok === false,
    },
    {
      emoji: "结", name: "结算落盘", duty: "正文落盘 + 章节索引 + 记忆同步",
      result: [
        meta ? `章节已登记（${meta.status ?? "未知状态"}）` : "未登记",
        agentSync ? (agentSync.ok === false ? `智能体同步失败：${String(agentSync.error ?? "")}` : "") : "未记录智能体同步结果",
      ].filter(Boolean).join("；"),
      warn: agentSync?.ok === false,
    },
  ];
  return (
    <section className="wb-card wb-proc">
      <header className="wb-card-head">本章产出记录</header>
      <ul className="wb-proc-list">
        {rows.map((r) => (
          <li key={r.name} className={r.warn ? "is-warn" : ""}>
            <span className="wb-proc-emoji">{r.emoji}</span>
            <div className="wb-proc-body">
              <div className="wb-proc-name">{r.name}<i>{r.duty}</i></div>
              <div className="wb-proc-result">{r.result}</div>
            </div>
          </li>
        ))}
      </ul>
      {meta?.summary && (
        <div className="wb-proc-summary">
          <b>章摘要</b>{meta.summary}
          {meta.hook && <><b>章末钩子</b>{meta.hook}</>}
        </div>
      )}
    </section>
  );
}
