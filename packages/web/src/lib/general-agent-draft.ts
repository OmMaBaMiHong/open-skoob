import { AgentMessageInputSchema, GeneralAttachmentSchema, GENERAL_ATTACHMENT_LIMIT, GENERAL_ATTACHMENT_MAX_BYTES,
  type AgentMessageInput, type GeneralAttachment, type ResourceRef } from "./general-agent-contracts";
import { apiUrl } from "./api-origin";
import { readAuth } from "./auth-storage";
import { ApiError } from "./api";
import { answerGeneralQuestion, createGeneralSession, sendGeneralMessage, uploadGeneralAttachment } from "./general-agent-api";
import type { Summoned } from "../types/composer";
import { isPromptRef, type PromptSelection } from "./prompt-library";
import type { GeneralAgentState } from "./general-agent-state";

export type GeneralMessageSelection = Pick<AgentMessageInput, "model" | "imageModel" | "artifactScope" | "selectedSkillAssetIds" | "selectedSkillVersions" | "selectedAgentAssetIds" | "capabilityRefs" | "creationStrategy" | "creationMode" | "officialPersonaId" | "binding" | "thinking" | "requestedSkills" | "disabledSkills" | "theater" | "bookContext">;
/** Domain transports translate to the same durable queue. Draft identity,
 * uploads, pending receipts and retry behavior never belong to the adapter. */
export interface GeneralDraftReceipt {runId: string; messageId?: string; domainError?: string}
export interface GeneralDraftTransport {
  key?: string; retainSession?: boolean;
  createSession?: (clientRequestId: string, signal: AbortSignal) => Promise<{ sessionId: string }>;
  prepareSession?: (sessionId: string, signal: AbortSignal) => Promise<void>;
  submit?: (input: AgentMessageInput, signal: AbortSignal) => Promise<GeneralDraftReceipt>;
}
export interface GeneralAnswerTarget { runId: string; questionId: string; revision: number; selectedOption?: number }
export interface DraftFile {
  uploadId: string; filename: string; size: number;
  status: "uploading" | "stored" | "failed" | "missing";
  attachment?: GeneralAttachment; error?: string;
}
export interface GeneralDraftState {
  sessionId: string | null; clientRequestId: string; text: string; files: DraftFile[]; references: ResourceRef[];
  pending: AgentMessageInput | null; phase: "idle" | "waiting_files" | "sending" | "uncertain";
  preserveTextOnAccept?: boolean;
  answer: GeneralAnswerTarget | null;
  promptSelections: PromptSelection[] | null; selectionPresentation?: Summoned | null;
  bookContext?: AgentMessageInput["bookContext"];
  pendingHistorySelectionFields?: Array<"agents" | "skills">;
  error: string | null; storageWarning: boolean;
}
/** Editable anonymous input only. Sessions, pending messages and run receipts
 * never cross the login boundary with this snapshot. */
export type GeneralDraftAnonymousInput = Pick<GeneralDraftState,
  "clientRequestId" | "text" | "files" | "references" | "promptSelections" | "selectionPresentation" | "bookContext">;
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const errorText = (error: unknown) => error instanceof Error ? error.message : "请求失败，请重试";
const uuid = () => crypto.randomUUID();
const fallback = new Map<string, string>();
function browserStorage(): DraftStorage {
  try { localStorage.getItem("skoob:general-draft-check"); return localStorage; }
  catch { return { getItem: key => fallback.get(key) ?? null, setItem: (key, value) => { fallback.set(key, value); throw new Error("浏览器未提供持久存储"); }, removeItem: key => { fallback.delete(key); } }; }
}

/** Shared by the homepage and a persisted conversation. Original file bytes stay
 * in memory; completed uploads and an uncertain message receipt survive reload. */
export class GeneralAgentDraft {
  private state: GeneralDraftState;
  private listeners = new Set<() => void>();
  private files = new Map<string, File>();
  private uploads = new Map<string, Promise<void>>();
  private sessionPending: Promise<string> | null = null;
  private preparedSessions = new Map<string, Promise<void>>();
  private sendPending: Promise<{ sessionId: string; runId: string; domainError?: string }> | null = null;
  private restoredPending: AgentMessageInput | null = null;
  private controller = new AbortController();
  private key: string;
  private identity = readAuth();
  constructor(private targetSessionId: string | null, private storage = browserStorage(), private transport: GeneralDraftTransport = {}) {
    this.key = `skoob:general-draft:v1:${encodeURIComponent(new URL(apiUrl("/"), window.location.href).origin)}:${encodeURIComponent(this.identity?.userId ?? "anonymous")}:${encodeURIComponent(targetSessionId ?? transport.key ?? "home")}`;
    this.state = { sessionId: targetSessionId, clientRequestId: uuid(), text: "", files: [], references: [], pending: null, answer: null, promptSelections: null, selectionPresentation: null, phase: "idle", error: null, storageWarning: false };
    try {
      const raw = this.storage.getItem(this.key); if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved.version !== 1 || typeof saved.clientRequestId !== "string" || typeof saved.text !== "string"
        || !(saved.sessionId === null || typeof saved.sessionId === "string") || (targetSessionId && saved.sessionId !== targetSessionId)
        || !Array.isArray(saved.files) || !Array.isArray(saved.references) || saved.files.length + saved.references.length > GENERAL_ATTACHMENT_LIMIT) throw new Error("草稿格式不正确");
      const files: DraftFile[] = saved.files.map((file: DraftFile) => {
        if (typeof file.uploadId !== "string" || typeof file.filename !== "string" || !Number.isSafeInteger(file.size) || file.size < 0) throw new Error("附件草稿格式不正确");
        const attachment = file.attachment ? GeneralAttachmentSchema.parse(file.attachment) : undefined;
        return { uploadId: file.uploadId, filename: file.filename, size: file.size, attachment,
          status: attachment ? "stored" : "missing", ...(attachment ? {} : { error: "刷新前上传未确认，请重新选择原文件" }) };
      });
      // Reuse message validation for resource shape and version checks.
      const pending = saved.pending ? AgentMessageInputSchema.parse(saved.pending) : null;
      if (pending && pending.sessionId !== saved.sessionId) throw new Error("草稿会话不一致");
      const answer = saved.answer ?? null;
      if (answer && (!pending || typeof answer.runId !== "string" || typeof answer.questionId !== "string" || !Number.isSafeInteger(answer.revision) || answer.revision < 1
        || (answer.selectedOption !== undefined && (!Number.isSafeInteger(answer.selectedOption) || answer.selectedOption < 0)))) throw new Error("回答草稿格式不正确");
      const references = saved.references.map((ref: ResourceRef) => {
        if (!["attachment", "artifact"].includes(ref.kind) || typeof ref.id !== "string" || !Number.isSafeInteger(ref.revision) || ref.revision < 1) throw new Error("引用草稿格式不正确");
        return { kind: ref.kind, id: ref.id, revision: ref.revision };
      });
      const promptSelections = saved.promptSelections == null ? null : saved.promptSelections.map((item: PromptSelection) => {
        if (!item?.ref || !isPromptRef(item.ref) || typeof item.ref.id !== "string" || typeof item.label !== "string"
          || (item.business !== undefined && !["writing", "deconstruction", "drama", "style"].includes(item.business))
          || (item.step !== undefined && typeof item.step !== "string")) throw new Error("模板选择草稿格式不正确");
        return { ref: { kind: item.ref.kind, id: item.ref.id }, label: item.label, business: item.business, step: item.step };
      });
      this.state = { ...this.state, pendingHistorySelectionFields:Array.isArray(saved.pendingHistorySelectionFields)?saved.pendingHistorySelectionFields.filter((field:unknown)=>field==="agents"||field==="skills"):undefined, bookContext: saved.bookContext, sessionId: saved.sessionId, clientRequestId: saved.clientRequestId, text: saved.text, files, references, promptSelections,
        selectionPresentation: Array.isArray(saved.selectionPresentation?.agents) && Array.isArray(saved.selectionPresentation?.skills) && Array.isArray(saved.selectionPresentation?.caps) ? saved.selectionPresentation : null, pending, preserveTextOnAccept: !!pending && saved.preserveTextOnAccept === true, answer, phase: pending ? "uncertain" : "idle", error: pending ? "上次发送尚未确认，重试将核对同一条消息" : null };
      this.restoredPending = pending;
    } catch { this.state = { ...this.state, error: "浏览器中的草稿无法读取，请重新输入；服务端会话仍然保留" }; }
  }
  getSnapshot = () => this.state;

  /** Reopen a draft only after its original intent message has a durable failure. */
  reconcileFailedIntent(conversation: Pick<GeneralAgentState, "sessionId" | "messages" | "runs">): boolean {
    const pending = this.restoredPending;
    if (!pending || pending !== this.state.pending || this.state.phase !== "uncertain" || this.state.answer
      || pending.sessionId !== conversation.sessionId || pending.bookContext?.sessionKind !== "book-create"
      || pending.bookContext.requestedIntent || this.controller.signal.aborted) return false;
    const message = conversation.messages.find(message => message.role === "user" && message.messageId === pending.messageId);
    const run = message && conversation.runs[message.runId];
    if (run?.status !== "failed") return false;
    this.restoredPending = null;
    this.change({ pending: null, phase: "idle", preserveTextOnAccept: false, error: run.summary || "生成意图卡失败" });
    return true;
  }
  captureAnonymousInput(): GeneralDraftAnonymousInput | null {
    if (this.identity || readAuth() || this.state.sessionId || this.state.pending) return null;
    const { clientRequestId, text, files, references, promptSelections, selectionPresentation, bookContext } = this.state;
    return structuredClone({ clientRequestId, text, files, references, promptSelections, selectionPresentation, bookContext });
  }
  /** The caller must establish an explicit same-tab OAuth handoff. An existing
   * owner's input or uncertain receipt stays intact; the caller can still use
   * the anonymous intent directly in its domain's creation form. */
  adoptAnonymousInput(input: GeneralDraftAnonymousInput): boolean {
    this.assertIdentity();
    if (this.state.phase !== "idle" || this.state.sessionId || this.state.pending || this.state.text || this.state.files.length
      || this.state.references.length || this.state.promptSelections?.length || this.state.bookContext
      || this.state.selectionPresentation && [this.state.selectionPresentation.agents, this.state.selectionPresentation.skills, this.state.selectionPresentation.caps].some(items => items.length)) return false;
    // Reuse the durable draft reader's attachment/reference validation and its
    // honest "missing" status for bytes that did not survive navigation.
    const raw = JSON.stringify({ ...input, version: 1, sessionId: null, pending: null, answer: null });
    const restored = new GeneralAgentDraft(null, { getItem: () => raw, setItem: () => {}, removeItem: () => {} });
    if (restored.state.error) throw new Error(restored.state.error);
    this.change(restored.state);
    return true;
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  activate() { if (this.controller.signal.aborted) this.controller = new AbortController(); }
  dispose() { this.controller.abort(); }
  private change(patch: Partial<GeneralDraftState>) {
    this.state = { ...this.state, ...patch };
    try { this.storage.setItem(this.key, JSON.stringify({ version: 1, clientRequestId: this.state.clientRequestId, sessionId: this.state.sessionId,
      text: this.state.text, files: this.state.files, references: this.state.references, pending: this.state.pending, preserveTextOnAccept: this.state.preserveTextOnAccept, answer: this.state.answer, promptSelections: this.state.promptSelections, selectionPresentation: this.state.selectionPresentation, pendingHistorySelectionFields:this.state.pendingHistorySelectionFields, bookContext: this.state.bookContext })); }
    catch { this.state = { ...this.state, storageWarning: true }; }
    for (const listener of this.listeners) listener();
  }
  private assertIdentity() {
    const current = readAuth();
    if (!this.identity || current?.userId !== this.identity.userId || current?.token !== this.identity.token) throw new Error("请使用原账号登录后再发送");
    this.controller.signal.throwIfAborted();
  }
  private editable() { if (this.state.phase !== "idle") throw new Error("请先确认当前发送结果"); }
  setBookContext(bookContext: AgentMessageInput["bookContext"]) { this.editable(); this.change({ bookContext }); }
  setText(text: string) { this.editable(); this.change({ text, error: null }); }
  setPromptSelections(promptSelections: PromptSelection[]) { this.editable(); this.change({ promptSelections: structuredClone(promptSelections), error: null }); }
  setSelectionPresentation(selectionPresentation: Summoned, pendingHistorySelectionFields: Array<"agents"|"skills"> = []) { this.editable(); this.change({ selectionPresentation: structuredClone(selectionPresentation), pendingHistorySelectionFields }); }
  addReference(ref: ResourceRef) {
    this.editable();
    if (this.state.references.some(item => item.id === ref.id && item.kind === ref.kind && item.revision === ref.revision)) return;
    if (this.state.files.length + this.state.references.length >= GENERAL_ATTACHMENT_LIMIT) throw new Error("每条消息最多附加8份材料");
    this.change({ references: [...this.state.references, ref] });
  }
  removeReference(index: number) { this.editable(); this.change({ references: this.state.references.filter((_, position) => position !== index) }); }
  async ensureSession(): Promise<string> {
    this.assertIdentity();
    if (this.state.sessionId) { await this.prepareSession(this.state.sessionId); return this.state.sessionId; }
    if (!this.sessionPending) {
      const signal = this.controller.signal;
      this.sessionPending = (this.transport.createSession ?? createGeneralSession)(this.state.clientRequestId, signal).then(async result => {
        // Publish the session only after the domain adapter has made it readable
        // by the conversation panel; otherwise its initial snapshot races adopt.
        await this.prepareSession(result.sessionId);
        signal.throwIfAborted(); this.change({ sessionId: result.sessionId }); return result.sessionId;
      }).finally(() => { this.sessionPending = null; });
    }
    const sessionId = await this.sessionPending;
    await this.prepareSession(sessionId);
    return sessionId;
  }
  private prepareSession(sessionId: string): Promise<void> {
    if (!this.transport.prepareSession) return Promise.resolve();
    let pending = this.preparedSessions.get(sessionId);
    if (!pending) {
      pending = this.transport.prepareSession(sessionId, this.controller.signal).catch(error => { this.preparedSessions.delete(sessionId); throw error; });
      this.preparedSessions.set(sessionId, pending);
    }
    return pending;
  }
  addFiles(files: File[]) {
    this.editable(); this.assertIdentity();
    if (this.state.files.length + this.state.references.length + files.length > GENERAL_ATTACHMENT_LIMIT) throw new Error("每条消息最多附加8份材料");
    if (files.some(file => file.size > GENERAL_ATTACHMENT_MAX_BYTES)) throw new Error("每个文件不能超过80 MiB");
    const added: DraftFile[] = files.map(file => { const uploadId = uuid(); this.files.set(uploadId, file); return { uploadId, filename: file.name, size: file.size, status: "uploading" }; });
    this.change({ files: [...this.state.files, ...added], error: null });
    for (const file of added) this.upload(file.uploadId);
  }
  retryFile(uploadId: string, replacement?: File) {
    this.editable(); this.assertIdentity();
    const stored = this.state.files.find(file => file.uploadId === uploadId); if (!stored) return;
    if (replacement) {
      this.files.set(uploadId, replacement);
      this.change({ files: this.state.files.map(file => file.uploadId === uploadId
        ? { ...file, filename: replacement.name, size: replacement.size, attachment: undefined } : file) });
    }
    if (!this.files.has(uploadId)) throw new Error("请重新选择原文件");
    this.upload(uploadId);
  }
  removeFile(uploadId: string) {
    this.editable(); this.files.delete(uploadId);
    this.change({ files: this.state.files.filter(file => file.uploadId !== uploadId) });
  }
  private upload(uploadId: string) {
    if (this.uploads.has(uploadId)) return;
    const file = this.files.get(uploadId)!; const signal = this.controller.signal;
    const update = (patch: Partial<DraftFile>) => { if (!signal.aborted) this.change({ files: this.state.files.map(item => item.uploadId === uploadId ? { ...item, ...patch } : item) }); };
    update({ status: "uploading", error: undefined });
    const pending = (async () => {
      try {
        const sessionId = await this.ensureSession();
        const attachment = await uploadGeneralAttachment(sessionId, uploadId, file, file.name, signal);
        update({ status: "stored", attachment });
      } catch (error) { update({ status: "failed", error: errorText(error) }); }
    })().finally(() => { this.uploads.delete(uploadId); });
    this.uploads.set(uploadId, pending);
  }
  /** Resolve existing upload receipts for another creation flow without sending a model message. */
  async prepareReferences(): Promise<ResourceRef[]> {
    this.assertIdentity();
    for (const file of this.state.files) {
      if (file.status === "failed" && this.files.has(file.uploadId)) this.upload(file.uploadId);
    }
    await Promise.all([...this.uploads.values()]); this.controller.signal.throwIfAborted();
    const unfinished = this.state.files.filter(file => !file.attachment || file.status !== "stored");
    if (unfinished.length) throw new Error(unfinished.map(file => `${file.filename}：${file.error ?? "上传尚未确认"}`).join("；")
      + (unfinished.some(file => !this.files.has(file.uploadId)) ? "。请重新选择原文件，输入已保留。" : "。原文件和输入已保留，再次发送会重试上传。"));
    return [...this.state.files.map(file => ({ kind: "attachment" as const, id: file.attachment!.id, revision: file.attachment!.revision })), ...this.state.references];
  }
  send(selection: GeneralMessageSelection, answer?: GeneralAnswerTarget, context?: string, textOverride?: string, preserveTextOnAccept = false): Promise<{ sessionId: string; runId: string; domainError?: string }> {
    if (this.sendPending) return this.sendPending;
    this.assertIdentity(); const signal = this.controller.signal;
    this.restoredPending = null;
    this.sendPending = (async () => {
      try {
        if (!this.state.pending) {
          // Freeze user selection before awaiting uploads; settings may change in another tab.
          const fixed = structuredClone(selection);
          const fixedAnswer = answer ? structuredClone(answer) : null;
          if (!(textOverride ?? this.state.text).trim() && !this.state.files.length && !this.state.references.length && fixed.theater?.action !== "autoplay") throw new Error("请输入内容或添加附件");
          // A new send retries interrupted uploads using their original receipt
          // identity. Completed files remain attached and are never uploaded again.
          this.change({ phase: this.state.files.some(file => file.status !== "stored") ? "waiting_files" : "sending", error: null });
          const sessionId = await this.ensureSession();
          const references = await this.prepareReferences();
          const input = AgentMessageInputSchema.parse({ ...fixed, sessionId, messageId: uuid(), parts: [
            ...(context ? [{ type: "text",text: context }] : []),
            ...((textOverride ?? this.state.text).trim() || fixed.theater?.action === "autoplay" ? [{ type: "text", text: textOverride ?? this.state.text }] : []),
            ...references.map(ref => ({ type: "resource", ref })),
          ] });
          this.change({ pending: input, answer: fixedAnswer, preserveTextOnAccept });
        }
        this.change({ phase: "sending", error: null });
        const input = this.state.pending!;
        await this.prepareSession(input.sessionId); signal.throwIfAborted();
        const question = this.state.answer;
        const receipt: GeneralDraftReceipt = question ? await answerGeneralQuestion(question.runId, question.questionId, question.revision, input, question.selectedOption, signal)
          : await (this.transport.submit ?? sendGeneralMessage)(input, signal);
        signal.throwIfAborted();
        if (receipt.domainError) { this.change({pending:null,answer:null,phase:"idle",error:receipt.domainError}); return {sessionId:input.sessionId,runId:receipt.runId,domainError:receipt.domainError}; }
        this.files.clear();
        this.change({ sessionId: this.targetSessionId ?? (this.transport.retainSession ? input.sessionId : null), clientRequestId: uuid(), text: this.state.preserveTextOnAccept ? this.state.text : "", files: [], references: [], pending: null, preserveTextOnAccept: false, answer: null, promptSelections: [], phase: "idle", error: null });
        return { sessionId: input.sessionId, runId: receipt.runId };
      } catch (error) {
        const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500
          && error.status !== 408 && error.code !== "IDENTITY_CHANGED" && error.code !== "IDEMPOTENCY_CONFLICT";
        if (!signal.aborted) this.change({ ...(rejected ? { pending: null, answer: null } : {}),
          phase: !rejected && this.state.pending ? "uncertain" : "idle", error: errorText(error) });
        throw error;
      }
    })().finally(() => { this.sendPending = null; });
    return this.sendPending;
  }
}
