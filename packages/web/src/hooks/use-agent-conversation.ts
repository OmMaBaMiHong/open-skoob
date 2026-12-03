import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useGeneralAgent } from "./use-general-agent";
import { ApiError, fetchRequestModel } from "../lib/api";
import { chatRequestParams, readModelChoice } from "../lib/model-choice";
import { AUTH_CHANGED_EVENT, readAuth } from "../lib/auth-storage";
import { executeAgentInteraction, fetchAgentInteraction, openAgentInteraction, openDeconstructionConversation, openTheaterConversation, adoptGeneralSession, type DeconstructionOriginal } from "../lib/general-agent-api";
import { generalInteractionActivity, type AgentInteractionActivity } from "../lib/general-agent-state";
import { TERMINAL_RUN_STATUSES, type AgentInteractionBinding, type AgentInteractionCommand, type AgentInteractionSnapshot, type AgentMessageInput,
  type ArtifactRef, type GeneralAttachment } from "../lib/general-agent-contracts";
import type { GeneralAgentDraft, GeneralMessageSelection } from "../lib/general-agent-draft";
import type { GeneralComposerControl } from "../components/agent/GeneralComposer";

export type AgentConversationSession = { kind: "session"; sessionId: string | null }
  | { kind: "binding"; binding: AgentInteractionBinding; preferredSessionId?: string }
  | { kind: "source"; sourceId: string }
  | { kind: "legacy"; sessionId: string }
  | { kind: "theater"; bookId: string; sessionUid: string; revision?: number };
export type AgentConversationResource = { sessionId: string } & ({ kind: "attachment"; resource: GeneralAttachment } | { kind: "artifact"; resource: ArtifactRef });
export const conversationResourceTitle = (item: AgentConversationResource) => item.kind === "attachment" ? item.resource.filename : item.resource.title;
export type AgentConversationReviewTarget = NonNullable<AgentInteractionSnapshot["target"]>;
type AgentInteractionTarget = AgentConversationReviewTarget;
export interface AgentConversationOptions {
  session: AgentConversationSession;
  interactionKey?: unknown;
  observeWhenHidden?: boolean;
  initialModel?: AgentMessageInput["model"];
  useBookThinking?: boolean;
  activity?: AgentInteractionActivity;
  operationActivity?: AgentInteractionActivity;
  reviewTarget?: AgentInteractionTarget | null;
  onProgress?: (reason?: "restored" | "changed") => void;
  onSent?: (sessionId: string) => void;
}
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : "会话操作失败，请重新连接";
const sameTarget = (a?: AgentInteractionTarget | null, b?: AgentInteractionTarget | null) => !!a && !!b && a.workflowId === b.workflowId && a.stepId === b.stepId && a.version === b.version;
const bindingKey = (binding?: AgentInteractionBinding) => binding ? `${binding.kind}:${binding.id}` : "";
const emptyDraft = () => null, idleSubscribe = () => () => undefined;

/** One persisted conversation controller. Business views supply identity/content;
 * connection, question, resources, execution, recovery and commands stay here. */
export function useAgentConversation(options: AgentConversationOptions) {
  const optionsRef = useRef(options); optionsRef.current = options;
  const source = options.session;
  const sessionKey = source.kind === "session" ? `session:${source.sessionId ?? "new"}` : source.kind === "source" ? `source:${source.sourceId}` : source.kind === "legacy" ? `legacy:${source.sessionId}` : source.kind === "theater" ? `theater:${source.bookId}:${source.sessionUid}` : bindingKey(source.binding);
  const preferred = source.kind === "binding" ? source.preferredSessionId : undefined;
  const [attempt, setAttempt] = useState(0), [identityEpoch, setIdentityEpoch] = useState(0);
  const scope = `${sessionKey}:${identityEpoch}`;
  const scopeRef = useRef(scope); scopeRef.current = scope;
  const [opened, setOpened] = useState<{ scope: string; sessionId: string; model?: AgentMessageInput["model"]; original?: DeconstructionOriginal } | null>(null);
  const [openError, setOpenError] = useState<{ scope: string; message: string; code?: string } | null>(null);
  const [operationFailure, setOperationFailure] = useState<{ scope: string; message: string; uncertainRequestId?: string } | null>(null);
  const setOperationError = useCallback((message: string | null) => setOperationFailure(message ? { scope: scopeRef.current, message } : null), []);
  const identity = useRef(readAuth());
  useEffect(() => {
    const changed = () => {
      const next = readAuth();
      if (next?.userId === identity.current?.userId && next?.token === identity.current?.token) return;
      identity.current = next; setIdentityEpoch(value => value + 1); setOperationError(null);
    };
    window.addEventListener(AUTH_CHANGED_EVENT, changed); window.addEventListener("storage", changed);
    return () => { window.removeEventListener(AUTH_CHANGED_EVENT, changed); window.removeEventListener("storage", changed); };
  }, []);
  useEffect(() => {
    setOperationError(null); setOpenError(null);
    if (source.kind === "session") return;
    const controller = new AbortController();
    const request = source.kind === "source" ? openDeconstructionConversation(source.sourceId, controller.signal)
      : source.kind === "theater" ? openTheaterConversation(source.bookId, source.sessionUid, controller.signal)
      : source.kind === "legacy" ? adoptGeneralSession(source.sessionId, controller.signal)
      : openAgentInteraction(source.binding, source.preferredSessionId, controller.signal);
    void request.then(value => { if (!controller.signal.aborted) setOpened({ ...value, scope }); })
      .catch(cause => { if (!controller.signal.aborted) setOpenError({ scope, message: errorText(cause), ...(cause instanceof ApiError ? { code: cause.code } : {}) }); });
    return () => controller.abort();
  }, [scope, preferred, source.kind === "theater" ? source.revision : undefined, attempt]);
  const [draft, setDraft] = useState<GeneralAgentDraft | null>(null);
  const input = useSyncExternalStore(draft?.subscribe ?? idleSubscribe, draft?.getSnapshot ?? emptyDraft, draft?.getSnapshot ?? emptyDraft);
  const sessionId = source.kind === "session" ? source.sessionId ?? input?.sessionId ?? null : opened?.scope === scope ? opened.sessionId : null;
  const agent = useGeneralAgent(sessionId, { observeWhenHidden: options.observeWhenHidden }), agentRef = useRef(agent); agentRef.current = agent;
  const latest = agent.state?.inputs.at(-1);
  const binding = source.kind === "source" ? { kind: "source" as const, id: source.sourceId } : source.kind === "binding" ? source.binding : latest?.binding;
  const currentBindingKey = bindingKey(binding), bindingRef = useRef(binding); bindingRef.current = binding;
  const [business, setBusiness] = useState<{ scope: string; key: string; snapshot: AgentInteractionSnapshot } | null>(null);
  const [businessError, setBusinessError] = useState<{ scope: string; key: string; message: string } | null>(null);
  const snapshotRequest = useRef(0);
  const pendingCommand = useRef<AgentInteractionCommand | null>(null), commandRunning = useRef(false);
  const [commandBusy, setCommandBusy] = useState(false);
  const draftActionRunning = useRef(false);
  const [draftActionBusy, setDraftActionBusy] = useState(false);
  const operationBusy = commandBusy || draftActionBusy;
  const snapshot = business?.scope === scope && business.key === currentBindingKey ? business.snapshot : undefined;
  // The book can finish initialization after the first conversation request.
  // Reconnect that same conversation once its authoritative review is readable.
  useEffect(() => {
    if (openError?.scope !== scope || openError.code !== "CREATION_INITIALIZING" || !snapshot?.target || snapshot.running) return;
    setOpenError(null); setAttempt(value => value + 1);
  }, [scope, openError, snapshot]);
  const snapshotRef = useRef(snapshot); snapshotRef.current = snapshot;
  useEffect(() => {
    const pending = pendingCommand.current;
    const target = snapshot?.target;
    if (commandBusy || !pending || pending.binding.kind !== "book"
      || bindingKey(pending.binding) !== currentBindingKey
      || !target || target.workflowId !== pending.target.workflowId || target.version <= pending.target.version) return;
    const advanced = pending.kind === "pause"
      ? snapshot.status === "paused" || !snapshot.running
      : target.stepId !== pending.target.stepId
        || snapshot.running || snapshot.status === "awaiting_review" || snapshot.status === "succeeded";
    if (!advanced) return;
    pendingCommand.current = null;
    setOperationFailure(failure =>
      failure?.scope === scope && failure.uncertainRequestId === pending.requestId ? null : failure);
  }, [commandBusy, currentBindingKey, scope, snapshot]);
  const loadInteraction = useCallback(async (signal?: AbortSignal) => {
    const current = bindingRef.current, currentScope = scopeRef.current, request = ++snapshotRequest.current;
    if (!current) return;
    const key = bindingKey(current);
    try {
      const value = await fetchAgentInteraction(current, signal);
      if (signal?.aborted || request !== snapshotRequest.current || scopeRef.current !== currentScope || bindingKey(bindingRef.current) !== key) return;
      setBusiness({ scope: currentScope, key, snapshot: value }); setBusinessError(null);
    } catch (cause) {
      if (signal?.aborted || request !== snapshotRequest.current || scopeRef.current !== currentScope || bindingKey(bindingRef.current) !== key) return;
      setBusiness(null); setBusinessError({ scope: currentScope, key, message: errorText(cause) });
    }
  }, []);
  const progressKey = [...Object.values(agent.state?.runs ?? {}).map(run => `${run.id}:${run.status}`),
    ...Object.values(agent.state?.tools ?? {}).filter(tool => !["prepared", "executing"].includes(tool.status)).map(tool => `${tool.callId}:${tool.status}`)].join("|");
  const observedProgress = useRef<{ scope: string; sessionId: string; key: string } | undefined>(undefined);
  useEffect(() => {
    if (!sessionId || !agent.state || agent.connection === "loading") return;
    const previous = observedProgress.current;
    const restored = previous?.scope !== scope || previous.sessionId !== sessionId;
    if (!restored && previous.key === progressKey) return;
    observedProgress.current = { scope, sessionId, key: progressKey };
    if (progressKey) optionsRef.current.onProgress?.(restored ? "restored" : "changed");
  }, [scope, sessionId, progressKey, agent.connection]);
  const recentActionVersion = useRef<{ key: string; version: number; at: number } | null>(null);
  // No separate polling loop: read on mount, domain revision, terminal tool/run
  // transitions and explicit recovery. Token/delta events do not reload business.
  useEffect(() => {
    if (!binding) return;
    const recent = recentActionVersion.current;
    if (recent && recent.key === currentBindingKey && typeof options.interactionKey === "number"
      && recent.version === options.interactionKey && Date.now() - recent.at < 2000) {
      return;
    }
    const controller = new AbortController(); void loadInteraction(controller.signal);
    return () => controller.abort();
  }, [scope, currentBindingKey, options.interactionKey, options.activity?.running, options.activity?.stopping, progressKey, attempt, loadInteraction]);
  useEffect(() => { pendingCommand.current = null; commandRunning.current = false; draftActionRunning.current = false; setCommandBusy(false); setDraftActionBusy(false); }, [scope, currentBindingKey]);
  const refresh = useCallback(async () => {
    try { await Promise.all([agentRef.current.refresh(), loadInteraction()]); setOperationError(null); }
    catch (cause) { setOperationError(errorText(cause)); }
  }, [loadInteraction]);
  const reconnect = useCallback(() => { setOperationError(null); setAttempt(value => value + 1); agentRef.current.reconnect(); }, []);
  const action = useCallback(async (kind: AgentInteractionCommand["kind"], feedback?: string, selectedModel?: AgentMessageInput["model"]) => {
    const current = snapshotRef.current;
    if (commandRunning.current || !current?.target || !current.actions.some(item => item.kind === kind)) return false;
    if ((kind === "confirm" || kind === "reject") && !sameTarget(optionsRef.current.reviewTarget, current.target)) { setOperationError("待审内容已更新，请先查看当前内容后再审阅"); return false; }
    commandRunning.current = true; setCommandBusy(true); setOperationError(null);
    const currentScope = scopeRef.current, key = bindingKey(current.binding);
    let submitted: AgentInteractionCommand | undefined;
    try {
      const pending = pendingCommand.current;
      const same = pending && pending.kind === kind && pending.feedback === feedback && bindingKey(pending.binding) === key
        && pending.target.workflowId === current.target.workflowId && pending.target.stepId === current.target.stepId && pending.target.version === current.target.version;
      const actionDef = current.actions.find(action => action.kind === kind);
      const implicitChoice = !selectedModel && actionDef?.modelSelection === "current" ? readModelChoice() : null;
      const candidateModel = selectedModel ?? (implicitChoice ? { service: implicitChoice.service, model: implicitChoice.id } : undefined);
      const changedRetryModel = same && current.binding.kind === "book" && (kind === "retry" || kind === "resume") && candidateModel
        && (pending.model?.service !== candidateModel.service || pending.model?.model !== candidateModel.model);
      if (changedRetryModel) {
        const latest = await fetchAgentInteraction(current.binding);
        if (scopeRef.current !== currentScope || bindingKey(bindingRef.current) !== key) return false;
        if (!sameTarget(latest.target, current.target)) {
          pendingCommand.current = null;
          setBusiness({ scope: currentScope, key, snapshot: latest });
          return false;
        }
      }
      if (!same || changedRetryModel) {
        const model = selectedModel ? {service:selectedModel.service,id:selectedModel.model}
          : actionDef?.modelSelection === "current" ? await fetchRequestModel() : null;
        if (scopeRef.current !== currentScope || bindingKey(bindingRef.current) !== key) return false;
        pendingCommand.current = { requestId: crypto.randomUUID(), binding: current.binding, kind, target: current.target,
          ...(kind === "pause" || kind === "cancel" || optionsRef.current.useBookThinking ? {} : { thinking: chatRequestParams().thinking }),
          ...(feedback === undefined ? {} : { feedback }), ...(model?.service && model.id ? { model: { service: model.service, model: model.id } } : {}) };
      }
      submitted = pendingCommand.current!;
      const result = await executeAgentInteraction(submitted);
      if (scopeRef.current !== currentScope || bindingKey(bindingRef.current) !== key) return false;
      if (result.target) recentActionVersion.current = { key, version: result.target.version, at: Date.now() };
      pendingCommand.current = null; setBusiness({ scope: currentScope, key, snapshot: result }); setBusinessError(null);
      optionsRef.current.onProgress?.();
      // Refresh the conversation transcript asynchronously so action controls unlock immediately.
      void agentRef.current.refresh().catch(() => undefined);
      return true;
    } catch (cause) {
      if (scopeRef.current !== currentScope || bindingKey(bindingRef.current) !== key) return false;
      const rejected = cause instanceof ApiError && cause.status >= 400 && cause.status < 500 && cause.status !== 408;
      if (submitted && rejected) pendingCommand.current = null;
      setOperationFailure({
        scope: currentScope,
        message: errorText(cause),
        ...(submitted && !rejected ? { uncertainRequestId: submitted.requestId } : {}),
      });
      return false;
    } finally {
      if (scopeRef.current === currentScope && bindingKey(bindingRef.current) === key) {
        commandRunning.current = false;
        setCommandBusy(false);
      }
    }
  }, []);
  const stopRun = useCallback((id: string) => {
    const currentScope = scopeRef.current;
    void agentRef.current.cancel(id).then(() => { if (scopeRef.current === currentScope) setOperationError(null); })
      .catch(cause => { if (scopeRef.current === currentScope) setOperationError(errorText(cause)); });
  }, []);
  const external = snapshot ? { running: snapshot.running, controlOwner: "business" as const, message: snapshot.running && options.activity?.running ? options.activity.message : snapshot.message,
    since: snapshot.running && options.activity?.running ? options.activity.since : undefined,
    stopping: snapshot.status === "stopping" || commandBusy, onStop: snapshot.actions.some(item => item.kind === "pause") ? () => void action("pause") : undefined }
    : options.activity ? { ...options.activity, controlOwner: "business" as const, onStop: binding ? undefined : options.activity.onStop } : undefined;
  const activity = operationBusy ? { running: true, message: "正在提交任务操作", stopping: true }
    : options.operationActivity?.running ? { ...options.operationActivity,controlOwner: "business" as const }
    : input?.phase === "waiting_files" || input?.phase === "sending" ? { running: true, message: input.phase === "waiting_files" ? "等待附件上传" : "正在发送" }
    : generalInteractionActivity(agent.state, stopRun, external) ?? external;
  const questionEntry = Object.entries(agent.state?.questions ?? {})[0];
  const question = !operationBusy && !external?.running && questionEntry ? { ...questionEntry[1], runId: questionEntry[0] } : undefined;
  const model = opened?.scope === scope ? opened.model ?? options.initialModel : options.initialModel;
  const initialSelection: GeneralMessageSelection | undefined = latest ?? (model ? { model, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast", creationMode: "conversation" } : undefined);
  const selection = source.kind === "source" && initialSelection ? { ...initialSelection,
    capabilityRefs: [...initialSelection.capabilityRefs.filter(ref => ref.kind !== "source" || ref.id !== source.sourceId), { kind: "source", id: source.sourceId }],
    creationStrategy: "fast" as const, officialPersonaId: "tianwang" } : initialSelection;
  const resources: AgentConversationResource[] = sessionId ? [
    ...(agent.state?.attachments ?? []).map(resource => ({ sessionId, kind: "attachment" as const, resource })),
    ...(agent.state?.artifacts ?? []).map(resource => ({ sessionId, kind: "artifact" as const, resource })),
  ] : [];
  const resourceLabels = Object.fromEntries(resources.map(item => [`${item.kind}:${item.resource.id}:${item.resource.revision}`, conversationResourceTitle(item)]));
  const runs = Object.values(agent.state?.runs ?? {}).filter(run => TERMINAL_RUN_STATUSES.has(run.status) || run.status === "waiting_user");
  const ready = useCallback((value: GeneralAgentDraft | null) => { setDraft(value); }, []);
  const composerControl = useRef<GeneralComposerControl | null>(null);
  const controlReady = useCallback((value: GeneralComposerControl | null) => { composerControl.current = value; }, []);
  const sendText = useCallback((text: string, selection?: Partial<GeneralMessageSelection>, preserveDraft?: boolean, options?: Parameters<GeneralComposerControl["sendText"]>[3]) => composerControl.current?.sendText(text, selection, preserveDraft, options) ?? Promise.resolve(false), []);
  const addSkills=useCallback((skills:Parameters<NonNullable<GeneralComposerControl["addSkills"]>>[0])=>composerControl.current?.addSkills?.(skills)??false,[]);
  const addCapabilities = useCallback((references: Parameters<GeneralComposerControl["addCapabilities"]>[0], removed?: Parameters<GeneralComposerControl["addCapabilities"]>[1]) => composerControl.current?.addCapabilities(references, removed) ?? false, []);
  const setBookContext = useCallback((context: import("../lib/general-agent-contracts").AgentMessageInput["bookContext"]) => {
    if (!draft || draft.getSnapshot().phase !== "idle") return false;
    draft.setBookContext(context); return true;
  }, [draft]);
  const changeText = useCallback((text: string) => { if (!draft) return false; draft.setText(text); return true; }, [draft]);
  const addReference = useCallback((ref: ArtifactRef) => {
    if (!draft) throw new Error("输入区尚未连接，请稍后重试");
    draft.addReference({ kind: "artifact", id: ref.id, revision: ref.revision });
  }, [draft]);
  const runDraftAction = useCallback(async (operation: (text: string) => Promise<boolean>) => {
    const state = draft?.getSnapshot(), currentScope = scopeRef.current;
    if (!draft || !state?.text.trim() || state.phase !== "idle" || commandRunning.current || draftActionRunning.current) return false;
    draftActionRunning.current = true; setDraftActionBusy(true); setOperationError(null);
    try {
      const accepted = await operation(state.text);
      if (scopeRef.current !== currentScope) return accepted;
      if (accepted && draft.getSnapshot().phase === "idle" && draft.getSnapshot().text === state.text) draft.setText("");
      if (accepted) await refresh();
      return accepted;
    } catch (cause) { if (scopeRef.current === currentScope) setOperationError(errorText(cause)); return false; }
    finally { if (scopeRef.current === currentScope) { draftActionRunning.current = false; setDraftActionBusy(false); } }
  }, [draft, refresh]);
  const sent = useCallback((id: string) => {
    optionsRef.current.onSent?.(id);
    if (id === agentRef.current.state?.sessionId) void refresh();
    optionsRef.current.onProgress?.();
  }, [refresh]);
  const error = (operationFailure?.scope === scope ? operationFailure.message : null) ?? (openError?.scope === scope ? openError.message : null)
    ?? (businessError?.scope === scope && businessError.key === currentBindingKey ? businessError.message : null) ?? agent.error;
  return { ...agent, original: opened?.scope === scope ? opened.original : undefined, reviewReady: sameTarget(options.reviewTarget, snapshot?.target), sessionId, composerSessionId: source.kind === "session" ? source.sessionId : sessionId, binding, scope, latestInput: latest, selection, question, resources, resourceLabels, runs, activity, error, refresh, reconnect, action,
    interaction: snapshot ? { snapshot, busy: operationBusy, onAction: action } : undefined,
    requiresSession: source.kind !== "session", connecting: source.kind !== "session" && !sessionId && openError?.scope !== scope, ready, input, controlReady, sendText, addCapabilities, addSkills, setBookContext, changeText, runDraftAction, addReference, sent };
}
export type AgentConversationController = ReturnType<typeof useAgentConversation>;
