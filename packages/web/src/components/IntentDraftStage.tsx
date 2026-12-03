import { IntentDraftContent, type DraftPhase } from "./IntentDraftContent";
import { useNovelReferenceRecommendations } from "../hooks/use-novel-reference-recommendations";
import { fetchGeneralSnapshot, fetchGeneralToolReceipt } from "../lib/general-agent-api";
import { NovelReferenceRecommendations, type UseNovelReferences } from "./NovelReferenceRecommendations";
import { CreationIntentCard } from "./CreationIntentCard";
import { AgentActivity } from "./AgentActivity";
import { EMPTY_PROGRESS, reduceAgentProgress } from "../lib/agent-progress";
/**
 * IntentDraftStage — 建书前的「意图卡」阶段。
 *
 * 为什么需要它：六步编排的第 ① 步 intent，在后端是**建书确认**本身
 * （propose_action / create_book），不是 workflow 里的一个普通步骤——
 * 书没建出来就没有 loop，也就没有任何可导的步骤。
 *
 * 所以引导模式和全自动模式在拿到真实 bookId 之前，都得先走这一段：
 *   开 book-create 会话 → 发灵感 → Agent 出意图卡（含三选一书名）
 *   → 用户确认 → 建书 → 拿到真 bookId → 交给 loop 驱动后五步
 *
 * 注意：别再用 `book-${Date.now()}` 伪造 id 直接进工作台：后端会 404，
 * 页面上所有按钮都会是死的（这正是之前那个"链路断了"的现象）。
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { Loader2, AlertCircle, Sparkles, CheckCircle2, Crown, Globe, Zap } from "lucide-react";
import { Link } from "react-router-dom";
import { BookTitleField } from "./BookTitleField";
import {
  createSession, callAgent, confirmCreateBook, ApiError,
  fetchBooks, AgentEventSource,
  type ToolExecution, type CreateBookPayload, type AgentEvent,
} from "../lib/api";
import { chatRequestParams, modelChoiceParams } from "../lib/model-choice";
import { novelSourceIds, workbenchMessageParams, type IntentDraftMode, type WorkbenchMessageInput, type WorkbenchReviewAction } from "../lib/workbench-chat";
import type { AgentMessageInput } from "../lib/general-agent-contracts";
import { EMPTY_SUMMON, type Summoned } from "../types/composer";
import { isPromptRef, type PromptRef } from "../lib/prompt-library";
import { Button, buttonClass } from "./ui/Button";
import { intentOptions, type IntentOption } from "../lib/intent-options";
import { mergeIntentThinking, type IntentThinking } from "../lib/chapter-thinking";

export type { DraftPhase } from "./IntentDraftContent";

interface ActionCard {
  readonly title: string;
  readonly summary: string;
  readonly instruction: string;
  readonly createBook: CreateBookPayload;
  readonly promptRefs?: ReadonlyArray<PromptRef>;
  readonly autonomouslyGenerated?: boolean;
}

/** 只消费工具成功返回的意图卡；模型原始参数尚未经过规范化和执行。 */
function extractCard(execs: ReadonlyArray<ToolExecution> | undefined): ActionCard | undefined {
  for (const exec of [...(execs ?? [])].reverse()) {
    if (exec.tool !== "propose_action" || exec.error || exec.status === "error") continue;
    const proposal = exec.details as { kind?: string; action?: string; title?: string; summary?: string;
      instruction?: string; actionPayload?: { createBook?: CreateBookPayload } } | undefined;
    const cb = proposal?.actionPayload?.createBook;
    if (proposal?.kind !== "proposed_action" || proposal.action !== "create_book" || !cb?.title) continue;
    return { title: proposal.title ?? "建书意图卡", summary: proposal.summary ?? "",
      instruction: proposal.instruction ?? "", createBook: cb };
  }
  return undefined;
}

/**
 * 按书名找刚建出来的书。
 * 后端的 bookId 由书名推导（会做 slug 处理），前端不能自己算，
 * 所以老老实实轮询书列表按 title 匹配。
 */
async function pollBookIdByTitle(title: string, tries = 12): Promise<string | null> {
  for (let i = 0; i < tries; i += 1) {
    const books = await fetchBooks().catch(() => []);
    const hit = books.find((b) => b.resourceOrigin !== "cloud" && (b.title === title || b.id === title));
    if (hit) return hit.id;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  tomato: "番茄", qidian: "起点", feilu: "飞卢", other: "其他",
};

const INTENT_MODE_LABELS: Record<IntentDraftMode, string> = {
  sequel: "续写", remold: "魔改", mixed: "融合", fresh: "原创", fanfic: "同人",
};

export interface IntentDraftHandle {
 ensureSession: () => Promise<{sessionId: string}>;
 sendMessage: (input: AgentMessageInput) => Promise<{runId: string; domainError?: string}>;
 send: (input: WorkbenchMessageInput) => Promise<string>; retry: () => Promise<string> }

interface IntentDraftProps {
  readonly restoredSessionId?: string | null;
  readonly referenceSelection?: boolean;
  readonly selectedReferences?: Summoned["caps"];
  readonly onToggleReference?: (reference: Summoned["caps"][number], checked: boolean) => void;
  readonly onPrepareReferences?: () => void;
  readonly onGenerateReferences?: () => void;
  readonly instruction: string;
  readonly onUseReferences?: UseNovelReferences;
  readonly externalConversation?: boolean; readonly onRetryMessage?: () => Promise<boolean>;
  readonly initialInput?: WorkbenchMessageInput;
  readonly strategy: "fast" | "simulate";
  /** 跟入口一致并存入书配置，作品库据此选择页面。 */
  readonly creationMode?: "guided" | "conversation" | "film";
  readonly approvalPolicy?: "review" | "auto";
  readonly autoConfirm?: boolean;
  readonly onPhase?: (phase: DraftPhase) => void;
  readonly onReviewChange?: (review: WorkbenchReviewAction | undefined) => void;
  readonly onCreated: (bookId: string) => void;
  readonly sourceCount?: number;
  readonly onChooseOption?: (option: IntentOption) => void;
}

export const IntentDraftStage = forwardRef<IntentDraftHandle, IntentDraftProps>(function IntentDraftStage({
  instruction, initialInput, strategy, approvalPolicy, creationMode, autoConfirm, onPhase, onReviewChange, onCreated,
  sourceCount = 0, onChooseOption, externalConversation, onRetryMessage, onUseReferences, restoredSessionId, referenceSelection, selectedReferences, onToggleReference, onPrepareReferences, onGenerateReferences,
}, ref) {
  const [liveText, setLiveText] = useState("");
  const [thinking, setThinking] = useState<IntentThinking | null>(null);
  const [recommendations, setRecommendations] = useState<unknown>(null);
  const [structuredPreview, setStructuredPreview] = useState(false);
  const structuredPreviewRef = useRef(false);
  const [progress, setProgress] = useState(EMPTY_PROGRESS);
  const [phase, setPhase] = useState<DraftPhase>("idle");
  const [previewJob, setPreviewJob] = useState<string | null>(null);
  const [restoredPreviewSession, setRestoredPreviewSession] = useState<string | null>(null);
  const [options, setOptions] = useState<IntentOption[]>([]);
  const [card, setCard] = useState<ActionCard | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [memberGate, setMemberGate] = useState(false);
  const startedRef = useRef(false);
  const sessionRef = useRef<string | null>(null);
  const confirmLock = useRef(false);
  const choiceMode = useRef<IntentDraftMode | undefined>(undefined);
  const lastRunId = useRef<string | null>(null);
  const sessionPending = useRef<Promise<{sessionId: string}> | null>(null);
  const ensureSession = useCallback(async () => {
    if (sessionRef.current) return { sessionId: sessionRef.current };
    if (!sessionPending.current) sessionPending.current = createSession({ sessionKind: "book-create", creationStrategy: strategy }).then(session => { sessionRef.current = session.sessionId; return {sessionId: session.sessionId}; }).finally(() => { sessionPending.current = null; });
    return sessionPending.current;
  }, [strategy]);
  const lastInputRef = useRef<WorkbenchMessageInput | null>(null);
  const [requestedMode, setRequestedMode] = useState<IntentDraftMode | null>(null);
  const fusion = referenceSelection || (requestedMode ? requestedMode === "mixed" : Boolean(card?.createBook.templateIds?.includes("mixed-policy")));
  const referenceQuery = useNovelReferenceRecommendations(fusion, sessionRef.current);

  const setPhaseBoth = useCallback((p: DraftPhase) => {
    setPhase(p);
    onPhase?.(p);
  }, [onPhase]);

  // Restore the current draft's persisted result, never replay its creation message.
  useEffect(() => {
    if (!restoredSessionId || sessionRef.current === restoredSessionId) return;
    const controller = new AbortController();
    void (async () => {
      const snapshot = await fetchGeneralSnapshot(restoredSessionId, controller.signal);
      const latestInput = snapshot.messages.at(-1);
      const mode = latestInput?.bookContext?.actionPayload?.intentDraftMode as IntentDraftMode | undefined;
      const latestRun = snapshot.runs.at(-1);
      const events = snapshot.events.filter(event => event.runId === latestRun?.id);
      const proposal = events.filter(event => event.type === "tool" && event.payload.name === "propose_action" && event.payload.status === "succeeded").at(-1);
      const receipt = proposal?.type === "tool" ? await fetchGeneralToolReceipt(restoredSessionId, proposal.runId, proposal.payload.callId, controller.signal) : null;
      if (controller.signal.aborted || lastInputRef.current) return;
      sessionRef.current = restoredSessionId;
      const restored = receipt ? extractCard([{ id: receipt.callId, tool: receipt.name, status: "completed", details: (receipt.receipt as {details?: unknown} | null)?.details }]) : undefined;
      const text = events.flatMap(event => event.type === "message" && event.payload.role === "assistant" ? event.payload.parts.flatMap(part => part.type === "text" ? [part.text] : []) : []).join("\n\n");
      setRequestedMode(mode ?? null); choiceMode.current = mode;
      setLiveText(text); setOptions(intentOptions(text));
      if (restored) {
        setCard({ ...restored, createBook: { ...restored.createBook, referenceBookIds: latestInput?.capabilityRefs.filter(ref => ref.kind === "book-team").map(ref => ref.id) ?? [] }, promptRefs: latestInput?.capabilityRefs.filter(isPromptRef), autonomouslyGenerated: true });
        setTitle(restored.createBook.title); setPhaseBoth("ready");
      } else if (latestRun?.status === "failed") {
        setError(latestRun.summary || "生成意图卡失败");
        setPhaseBoth("error");
      } else if (latestRun?.status === "running") {
        setRestoredPreviewSession(restoredSessionId);
        setPhaseBoth("drafting");
      } else if (text) setPhaseBoth("clarifying");
    })().catch(cause => {
      if (!controller.signal.aborted) { setError(cause instanceof Error ? cause.message : "意图卡恢复失败"); setPhaseBoth("error"); }
    });
    return () => controller.abort();
  }, [restoredSessionId, setPhaseBoth]);

  const draft = useCallback(async (input: WorkbenchMessageInput, canonical?: AgentMessageInput) => {
      lastInputRef.current = input;
      setRestoredPreviewSession(null);
      const mode = input.intentDraftMode ?? choiceMode.current;
      const sources = novelSourceIds(input.summoned);
      const referenceBookIds = input.summoned.caps.filter(cap => cap.ref.kind === "book-team").map(cap => cap.ref.id);
      const scope = input.intentInheritScope;
      if (sources.length > 0 && mode === "fresh") {
        throw new Error("已选择母本，不能使用原创弱参考。请选择续作、同人、魔改或融合。");
      }
      if (mode) choiceMode.current = mode;
      setRequestedMode(mode ?? null);
      const scopeClause = scope && scope !== "none" && sources.length > 0
        ? `继承范围：${scope === "style-only" ? "只借写法——本书的世界观、大纲、角色全部原创，仅继承母本的文风、叙事节奏与情节设计法（钩子/反转/爽点布局），母本的人物、设定、事件不得作为本书事实。" : "全盘继承——母本的写法与世界观资产按所选模式保留。"}`.concat("请把 createBook.inheritScope 写为 \"" + scope + "\"。")
        : "";
      const promptRefs = input.summoned.caps.map(cap => cap.ref).filter(isPromptRef).map(ref => ({ kind: ref.kind, id: ref.id }));
      setProgress({ items: [], active: true });
      setLiveText("");
      setThinking(null);
      setStructuredPreview(false);
      structuredPreviewRef.current = false;
      setPhaseBoth("drafting");
      setError(null);
      try {
        if (canonical) {
          if (sessionRef.current !== canonical.sessionId) setRecommendations(null);
          sessionRef.current = canonical.sessionId;
        }
        else await ensureSession();
        const res = await callAgent({
          background: true,
          creationStrategy: canonical?.creationStrategy ?? strategy,
          ...workbenchMessageParams(mode ? { ...input, text: `${input.text}\n\n我已选择${INTENT_MODE_LABELS[mode]}，模式 Skill 为 ${mode}-policy。${scopeClause}请读取该模式 Skill，结合本次母本、已有对话和补充要求，直接拟一版可修改的意图卡；保留全部真实母本编号和已选模式，生成后等我确认建书。` } : input.intentOption ? { ...input, text: `${input.text}\n\n这是我对你提供的候选方案的明确选择。请保留已有对话中确定的创作模式与约束，结合本次选择补齐未定内容，直接调用 propose_action（action=create_book）生成可确认的意图卡；保留真实母本编号，生成后等我确认建书。` } : input),
          sessionId: sessionRef.current!,
          sessionKind: "book-create",
          ...(input.model ? {} : modelChoiceParams()),
          ...(canonical ? { ...canonical.bookContext, messageId: canonical.messageId, resourceRefs: canonical.parts.flatMap(part => part.type === "resource" ? [part.ref] : []),
            model: canonical.model.model, service: canonical.model.service, thinking: canonical.thinking, disabledSkills: canonical.disabledSkills } : {}),
        }, setPreviewJob);
        lastRunId.current = res.details?.generalRunId ?? null;
        if (res.error) throw new Error(res.error.message || "生成意图卡失败");
        setLiveText(res.response?.trim() || "");
        const nextOptions = intentOptions(res.response ?? "");
        setOptions(nextOptions);
        setStructuredPreview(false);
        structuredPreviewRef.current = false;
        setProgress(previous => reduceAgentProgress(previous, { type: "agent:complete", data: { sessionId: sessionRef.current } }, sessionRef.current));
        const recommendation = res.details?.toolExecutions?.filter(exec => exec.tool === "recommend_novel_references" && exec.status === "completed").at(-1);
        if (recommendation) setRecommendations(recommendation.details);
        const c = extractCard(res.details?.toolExecutions);
        if (c) {
          if (sources.length > 0 && !mode && c.createBook.templateIds?.includes("fresh-policy")) {
            throw new Error("已选择母本，不能使用原创弱参考。请明确保留和改造的范围，再生成二创意图卡。");
          }
          const selectedSources = sources;
          // 母本引用来自用户选择，改写意图卡时不让模型重命名资产编号。
          const createBook = { ...c.createBook, referenceBookIds, templateIds: [...new Set([
            ...selectedSources,
            ...(c.createBook.templateIds ?? []).filter(id => !id.startsWith("novel-source-") && !id.startsWith("cloud:")
              && (!mode || !["sequel-policy", "remold-policy", "mixed-policy", "fresh-policy", "fanfic-policy"].includes(id))
              && (sources.length > 0 || referenceBookIds.length > 0 || !["sequel-policy", "remold-policy", "mixed-policy", "fanfic-policy"].includes(id))),
            ...(mode ? [`${mode}-policy`] : []),
          ])] };
          setCard({ ...c, createBook, promptRefs, autonomouslyGenerated: Boolean(mode || input.intentOption || card?.autonomouslyGenerated) });
          setTitle(c.createBook.title);
          setPhaseBoth("ready");
        } else {
          if (!res.response?.trim()) throw new Error("智能体没有返回内容，请重试。");
          setPhaseBoth("clarifying");
        }
        return res.response?.trim() || c?.summary || "意图卡已更新，请在中间查看并确认。";
      } catch (e) {
        setProgress(previous => reduceAgentProgress(previous, { type: "agent:error", data: { sessionId: sessionRef.current } }, sessionRef.current));
        setError(e instanceof Error ? e.message : "生成意图卡失败");
        setPhaseBoth("error");
        throw e;
      } finally {
        setPreviewJob(null);
      }
  }, [card, setPhaseBoth, strategy, ensureSession]);

  /* 失败重试 = 原样重发上一次请求（503/超时这类硬失败的主要出路）；方案取舍仍走候选选项。 */
  const retryLast = useCallback(async (): Promise<string> => {
    if (externalConversation && onRetryMessage) { await onRetryMessage(); return ""; }
    const last = lastInputRef.current;
    if (!last) return "";
    return draft(last);
  }, [draft, externalConversation, onRetryMessage]);

  const sendMessage = useCallback(async (input: AgentMessageInput) => {
    const action = input.bookContext?.actionPayload ?? {};
    const mode = action.intentDraftMode as IntentDraftMode | undefined;
    const summoned = { agents: [], skills: [...new Set([...(input.requestedSkills ?? []), ...input.selectedSkillAssetIds])].map(id => ({ id, name: id, ...(input.selectedSkillAssetIds.includes(id) ? { assetId: id, version: input.selectedSkillVersions?.[id] } : {}) })),
      caps: input.capabilityRefs.map(ref => ({ref: ref as import("../lib/api").CapabilityRef, label: ref.id})) };
    try { await draft({ text: input.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n\n"), summoned, files: [],
      model: {service: input.model.service, serviceLabel: input.model.service, id: input.model.model, name: input.model.model}, brainstormCardId: input.bookContext?.brainstormCardId,
      intentDraftMode: mode, intentInheritScope: action.intentInheritScope as import("../lib/workbench-chat").IntentInheritScope | undefined, intentOption: action.intentOption as string | undefined }, input); } catch (cause) { if (lastRunId.current) return {runId:lastRunId.current,domainError:cause instanceof Error ? cause.message : "意图卡未完成，请继续补充"}; throw cause; }
    if (!lastRunId.current) throw new Error("原任务回执尚未确认，请重试核对同一条消息");
    return {runId: lastRunId.current};
  }, [draft]);
  useImperativeHandle(ref, () => ({ ensureSession, sendMessage, send: draft, retry: retryLast }), [ensureSession, sendMessage, draft, retryLast]);

  /* 从创作首页进入时自动生成；直接打开时等待右侧输入。 */
  useEffect(() => {
    if (externalConversation) return;
    const input = initialInput ?? { text: instruction, summoned: EMPTY_SUMMON, files: [], model: null };
    if (startedRef.current || (!input.text.trim() && !input.files.length)) return;
    startedRef.current = true;
    void draft(input).catch(() => undefined);
  }, [instruction, initialInput, draft, externalConversation]);
  /** SSE 里捎带回来的 bookId（book:creating / book:created）。 */
  const sseBookIdRef = useRef<string | null>(null);

  useEffect(() => {
    const resumePreview = phase === "drafting" && restoredPreviewSession && restoredPreviewSession === restoredSessionId;
    if (!previewJob && phase !== "creating" && !resumePreview) return;
    const es = new AgentEventSource((e: AgentEvent) => {
      if (e.type === "agent:job" && previewJob && (e.data as { jobId?: string } | null)?.jobId === previewJob) {
        // The existing job waiter now reads the durable receipt. Release its
        // preview connection so that the receipt can use the same origin.
        setPreviewJob(current => current === previewJob ? null : current);
        return;
      }
      setProgress(previous => reduceAgentProgress(previous, e, sessionRef.current));
      const streamed = e.data as {sessionId?: string;text?: string;structured?: boolean};
      if (e.type === "intent:thinking" && streamed.sessionId === sessionRef.current) {
        const chunk = e.data as Record<string, unknown>;
        if (chunk.runId !== lastRunId.current) setThinking(previous => mergeIntentThinking(previous, chunk));
        return;
      }
      if (streamed.sessionId === sessionRef.current && (e.type === "draft:delta" || e.type === "intent:delta") && streamed.text) {
        const changed = structuredPreviewRef.current !== !!streamed.structured;
        structuredPreviewRef.current = !!streamed.structured;
        setStructuredPreview(!!streamed.structured);
        setLiveText(previous => (changed ? "" : previous) + streamed.text);
      }
      if (e.type !== "book:creating" && e.type !== "book:created") return;
      const data = e.data as { bookId?: unknown; sessionId?: unknown } | null;
      if (!sessionRef.current || data?.sessionId !== sessionRef.current) return;
      const id = data.bookId;
      if (typeof id === "string" && id) sseBookIdRef.current = id;
    }, undefined, { sessionId: sessionRef.current, pauseWhenHidden: true });
    es.connect();
    return () => es.disconnect();
  }, [phase, previewJob, restoredPreviewSession, restoredSessionId]);

  // Editing/removing an expert chip changes the materials, so the next action updates the intent.
  const referenceKey = selectedReferences?.filter(item => item.ref.kind === "book-team").map(item => item.ref.id).sort().join("\n");
  // Closing the picker starts generation asynchronously. The previous card can
  // still be visible for a render and must not reopen the selection mid-submit.
  const checkedReferences = useRef({ card, referenceKey });
  useEffect(() => {
    const previous = checkedReferences.current;
    checkedReferences.current = { card, referenceKey };
    if ((previous.card !== card || previous.referenceKey !== referenceKey)
      && !referenceSelection && phase === "ready" && fusion && referenceKey !== undefined && card
      && referenceKey !== [...(card.createBook.referenceBookIds ?? [])].sort().join("\n")) onPrepareReferences?.();
  }, [phase, fusion, referenceSelection, referenceKey, card, onPrepareReferences]);

  /* ── 确认建书 ── */
  const confirm = useCallback(async (chosen: string) => {
    if (referenceSelection || !card || !sessionRef.current || !chosen.trim() || phase === "clarifying" || phase === "drafting" || phase === "creating" || confirmLock.current) return;
    confirmLock.current = true;
    setPhaseBoth("creating");
    setError(null);
    setMemberGate(false);
    sseBookIdRef.current = null;
    try {
      const res = await confirmCreateBook({
        sessionId: sessionRef.current,
        instruction: card.instruction,
        createBook: { ...card.createBook, title: chosen },
        creationStrategy: strategy,
        promptRefs: card.promptRefs,
        ...(approvalPolicy ? { approvalPolicy } : {}),
        ...(creationMode ? { creationMode } : {}),
        // 确认时刻的使用态选择会被后端钉进 creationLoop——整条六步流水线按它跑。
        ...chatRequestParams(),
      });
      if (res.error) throw new Error(res.error.message || "建书失败");
      // 建书是异步的：响应返回时 activeBookId 常常还没填上。
      // 三级兜底：响应字段 → SSE book:creating/created 捎带的 id → 按书名轮询书列表。
      const bookId =
        res.creationLoop?.bookId
        ?? res.session?.activeBookId
        ?? sseBookIdRef.current
        ?? (await pollBookIdByTitle(chosen));
      if (!bookId) {
        throw new Error("书已在后台创建，但没能确认它的 id —— 去作品库看看是否已经出现。");
      }
      onCreated(bookId);
    } catch (e) {
      if (e instanceof ApiError && (e.code === "MEMBER_REQUIRED" || e.status === 403)) {
        setMemberGate(true);
        setError(e.message);
      } else {
        setError(e instanceof Error ? e.message : "建书失败");
      }
      setPhaseBoth("error");
    } finally {
      confirmLock.current = false;
    }
  }, [referenceSelection, card, phase, strategy, approvalPolicy, creationMode, onCreated, setPhaseBoth]);

  const confirmLatest = useRef(confirm);
  confirmLatest.current = confirm;
  useEffect(() => {
    onReviewChange?.(card && !referenceSelection && phase !== "clarifying" ? {
      label: "意图卡",
      description: `当前书名${title.trim() ? `《${title.trim()}》` : "尚未填写"}。可在中间调整书名与方案，确认后进入世界观生成。`,
      disabled: !title.trim() || phase === "drafting" || phase === "creating",
      onConfirm: () => { void confirmLatest.current(title.trim()); },
    } : undefined);
  }, [card, title, phase, referenceSelection, onReviewChange]);
  useEffect(() => () => onReviewChange?.(undefined), [onReviewChange]);

  /* 全自动：卡片一到就自动确认 */
  const autoDone = useRef(false);
  useEffect(() => {
    if (referenceSelection || !autoConfirm || phase !== "ready" || !card || card.autonomouslyGenerated || autoDone.current) return;
    autoDone.current = true;
    void confirm(card.createBook.title);
  }, [referenceSelection, autoConfirm, phase, card, confirm]);

  /* ── 渲染 ── */
  const referenceData = fusion ? referenceQuery.data : recommendations;
  const selectingReferences = fusion && referenceSelection;
  const referenceList = selectingReferences && (referenceQuery.loading || referenceQuery.error)
    ? <section className="so-block" aria-label="可参考的知识图谱书目"><p role="status">{referenceQuery.loading ? "正在读取你可访问的知识图谱书目…" : referenceQuery.error}</p>
      {referenceQuery.error && <Button onClick={referenceQuery.retry}>重新加载推荐</Button>}</section>
    : fusion || referenceData != null ? <NovelReferenceRecommendations data={referenceData} onUse={onUseReferences} selection={selectedReferences} onToggle={onToggleReference}
      display={fusion && !referenceSelection ? "summary" : "picker"}
      onEdit={fusion ? onPrepareReferences : undefined} disabled={phase === "drafting" || phase === "creating"} /> : null;
  const availableOptions = useMemo(() => sourceCount > 0 ? options.filter(option => option.mode !== "fresh") : options, [sourceCount, options]);
  const actions: IntentOption[] = availableOptions.length ? availableOptions : sourceCount > 0 && (phase === "clarifying" || phase === "error") ? [{
    label: "帮我拟一版方案", text: "请结合已选母本和已经明确的方向，你来拟一版可修改的完整方案，未定设定由你补齐。",
  }] : [];
  if (referenceSelection && phase !== "drafting" && phase !== "creating") return <div className="idraft-question">
    <section className="so-block"><header className="so-block-head">选择融合参考作品</header>
      <p>先选择要参考的作品，再生成意图卡。可以选一本或多本，也可以仅用当前母本继续。</p></section>
    {referenceList}
    <div className="novel-references-action"><span>收起书库会保留选择；点击后按需读取所选资料。</span>
      <Button onClick={onGenerateReferences}>{card ? "更新意图卡" : "按当前选择生成意图卡"}</Button></div>
  </div>;
  const cb = card?.createBook;
  const candidates = cb?.titleCandidates?.length ? cb.titleCandidates : cb ? [cb.title] : [];
  const busy = phase === "creating";

  return (
    <IntentDraftContent phase={phase} text={liveText} thinking={thinking?.parts.map(part => part.text).join("\n")} structuredPreview={structuredPreview} progress={progress}
      modeLabel={requestedMode ? INTENT_MODE_LABELS[requestedMode] : undefined} options={actions}
      optionsLabel={options.length ? "选择一个，继续完善方案" : "也可以先看一版方案"}
      onChooseOption={onChooseOption ? option => {
        if (option.mode === "mixed" && onPrepareReferences) onPrepareReferences();
        else onChooseOption(option);
      } : undefined} supplemental={referenceList} error={error}>
    {card && cb && <CreationIntentCard type={creationMode === "film" ? "影游创作" : "长篇小说"} status={busy ? "正在确认" : "待确认"} actions={
      <Button variant="primary" onClick={() => void confirm(title.trim())} disabled={busy || !title.trim()}>
        {busy ? <Loader2 size={15} className="spin" /> : <CheckCircle2 size={15} />}
        {busy ? "正在确认…" : "确认并开始创作"}
      </Button>
    }><div className="idraft">
      <AgentActivity progress={progress} busy={busy} />
      <div className="idraft-cap"><Sparkles size={13} /> {card.title}</div>
      {card.autonomouslyGenerated && <p className="idraft-sum">规划师拟定 · 可继续调整</p>}
      {card.summary && <p className="idraft-sum">{card.summary}</p>}
      {referenceList}

      <section className="so-block">
        <header className="so-block-head">
          <span className="so-block-label">
            新书书名{candidates.length > 1 ? `（${candidates.length} 选 1）` : ""}
          </span>
        </header>
        <BookTitleField candidates={candidates} title={title} onChange={setTitle} disabled={busy} variant="idraft" />
      </section>

      <div className="so-meta">
        {cb.genre && <span>题材 {cb.genre}</span>}
        {cb.platform && <span>平台 {PLATFORM_LABELS[cb.platform] ?? cb.platform}</span>}
        {cb.targetChapters ? <span>{cb.targetChapters} 章</span> : null}
        {cb.chapterWordCount ? <span>{cb.chapterWordCount} 字/章</span> : null}
        <span className="idraft-engine">
          {strategy === "simulate" ? <><Globe size={12} /> 世界模拟引擎</> : <><Zap size={12} /> 快速直出</>}
        </span>
      </div>

      {cb.synopsis && (
        <section className="so-block">
          <header className="so-block-head"><span className="so-block-label">简介</span></header>
          <div className="so-block-body">{cb.synopsis}</div>
        </section>
      )}

      {card.instruction && (
        <details className="idraft-full">
          <summary>展开完整意图卡</summary>
          <pre>{card.instruction}</pre>
        </details>
      )}

      {error && (
        <div className={`idraft-alert ${memberGate ? "is-member" : ""}`}>
          {memberGate ? <Crown size={14} /> : <AlertCircle size={14} />}
          <span>{error}</span>
          {memberGate && <Link to="/pricing?from=simulate" className={buttonClass({ size: "sm" }) + " idraft-alert-btn"}>查看套餐</Link>}
        </div>
      )}

    </div></CreationIntentCard>}
    </IntentDraftContent>
  );
});
