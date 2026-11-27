import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  withIdleAgentSession, restoreAgentMessagesFromTranscriptEvents, readTranscriptEvents,
  generalToolDisplay, generalExecutionMessages, readFileBinary, appendManualSessionMessages, committedMessageEvents, TranscriptEventSchema,
  type ResourceRef, type BookSession, type SessionKind, type TranscriptEvent,
  type AgentSessionResult, type AgentSessionAttachment, type AgentMessageInput, type PublicEvent, type PublicEventData,
} from "@skoob/core";
import { GeneralAgentError, type GeneralAgentStore } from "@skoob/core/db";
import type { GeneralAgentService } from "./service.js";

const text = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content)
  ? content.flatMap(part => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n") : "";
export const legacyMessageId = (sessionId: string, requestKey: string) => `legacy:${createHash("sha256").update(JSON.stringify([sessionId, requestKey])).digest("hex")}`;

const HISTORY_SOURCE = "legacy-book-transcript";
type HistoryEntry = Parameters<GeneralAgentStore["appendConversationHistory"]>[2]["entries"][number];

/** One converter for initial adoption, explicit confirmations and background domain completions. */
function legacyHistoryEntries(transcript: TranscriptEvent[], sessionKind?: SessionKind): HistoryEntry[] {
  const committed = new Set(committedMessageEvents(transcript).map(event => event.uuid));
  const requestKinds = new Map(transcript.filter(event => event.type === "request_started").map(event => [event.requestId, event.sessionKind]));
  const argumentsByCall = new Map<string, unknown>();
  const entries: HistoryEntry[] = [];
  for (const event of transcript) {
    if (event.type !== "message") continue;
    const message = event.message as Record<string, unknown>;
    const entry: HistoryEntry = { seq: event.seq, messages: [], events: [], tools: [] };
    const modelMessage: Record<string, unknown> = { ...message, timestamp: event.timestamp, generalDomainEvidence: true };
    if (Array.isArray(message.content)) modelMessage.content = message.content.filter(part => part?.type !== "thinking");
    if (event.role === "assistant" && Array.isArray(message.content)) for (const part of message.content) {
      if (part?.type === "toolCall" && typeof part.id === "string") argumentsByCall.set(`${event.requestId}:${part.id}`, part.arguments);
    }
    const requestKind = requestKinds.get(event.requestId);
    const knownMode = !sessionKind || requestKind === sessionKind
      || ((sessionKind === "book" || sessionKind === "book-create") && (requestKind === "book" || requestKind === "book-create"));
    const hasTool = event.role === "toolResult" || (Array.isArray(message.content) && message.content.some(part => part?.type === "toolCall"));
    if (committed.has(event.uuid) && (knownMode || (requestKind === undefined && !hasTool))) entry.messages.push(modelMessage);
    // Failed paid partial text remains visible; only committed evidence enters model history.
    if (event.role === "user" || event.role === "assistant" || event.role === "system") {
      const content = text(message.content);
      const sender = { ...(typeof message.senderId === "string" ? { id: message.senderId } : {}),
        ...(typeof message.senderName === "string" ? { name: message.senderName } : {}) };
      if (content) entry.events.push({ type: "message", payload: { messageId: event.uuid, role: event.role === "user" ? "user" : "assistant",
        parts: [{ type: "text", text: content }], final: true, presentation: { timestamp: event.timestamp, ...(event.role === "system" ? { kind: "system" as const } : {}) }, ...(Object.keys(sender).length ? { sender } : {}) } });
    }
    if (event.role === "toolResult") {
      const name = typeof message.toolName === "string" ? message.toolName : undefined;
      const originalCallId = event.toolCallId ?? (typeof message.toolCallId === "string" ? message.toolCallId : undefined);
      if (name && originalCallId) {
        const callId = legacyMessageId(event.requestId, originalCallId);
        const display = generalToolDisplay({ name, label: name, args: {}, stage: "finished", result: message });
        const status = message.isError ? "failed" : "succeeded";
        const args = argumentsByCall.get(`${event.requestId}:${originalCallId}`);
        entry.tools.push({ callId, name, status, receipt: { ...message, ...(args !== undefined ? { args } : {}) } });
        entry.events.push({ type: "tool", payload: { callId, name, label: display.label, status, summary: display.summary } });
      }
    }
    const manual = event.role === "assistant" && Array.isArray(event.legacyDisplay?.toolExecutions) ? event.legacyDisplay.toolExecutions : [];
    const results: unknown[] = [];
    for (const [index, value] of manual.entries()) {
      if (!value || typeof value !== "object") continue;
      const exec = value as Record<string, unknown>;
      if (typeof exec.tool !== "string") continue;
      const callId = legacyMessageId(event.requestId, `manual:${exec.id ?? index}`);
      const status = exec.status === "completed" ? "succeeded" : exec.status === "error" ? "failed" : "unknown";
      const result = { role: "toolResult", toolCallId: callId, toolName: exec.tool, timestamp: event.timestamp,
        content: [{ type: "text", text: typeof exec.result === "string" ? exec.result : typeof exec.error === "string" ? exec.error : "原领域动作回执已保存" }],
        details: exec.details, isError: status === "failed", args: exec.args, legacyExecution: exec };
      entry.tools.push({ callId, name: exec.tool, status, receipt: result });
      const display = generalToolDisplay({ name: exec.tool, label: typeof exec.label === "string" ? exec.label : exec.tool, args: {}, stage: "finished", result });
      entry.events.push({ type: "tool", payload: { callId, name: exec.tool, label: display.label, status, summary: display.summary } });
      if (committed.has(event.uuid) && knownMode) {
        // A matched historical call/result pair records the explicit action; the worker
        // will never mistake it for a missing tool invocation and repeat paid work.
        const blocks = Array.isArray(modelMessage.content) ? modelMessage.content : [{ type: "text", text: text(modelMessage.content) }];
        modelMessage.content = [...blocks, { type: "toolCall", id: callId, name: exec.tool, arguments: exec.args ?? {} }];
        results.push({ ...result, generalDomainEvidence: true });
      }
    }
    entry.messages.push(...results);
    entries.push(entry);
  }
  return entries;
}

function settledTranscriptAfter(transcript: TranscriptEvent[]): number {
  // Manual appends write one original request at a time. Never advance past a
  // partially written request: its commit may arrive after an adoption/refresh.
  return Math.max(0, ...transcript.filter(event => event.type === "request_committed" || event.type === "request_failed").map(event => event.seq));
}

/** Recover increments after a crash as well as mirroring live explicit-domain appends. */
export async function syncCanonicalBookHistory(store: GeneralAgentStore, ownerId: string, sessionId: string): Promise<void> {
  const original = (await store.pool.query<{ session_kind: SessionKind }>("SELECT session_kind FROM agent_session WHERE slug=$1 AND owner_user_id=$2 AND general_contract_version=1", [sessionId, ownerId])).rows[0];
  if (!original) return;
  const cursor = await store.conversationHistoryCursor(ownerId, sessionId, HISTORY_SOURCE);
  const rows = await store.pool.query<{ payload: unknown }>("SELECT payload FROM agent_session_event WHERE session_id=$1 AND seq>$2 ORDER BY seq", [sessionId, cursor]);
  const transcript = rows.rows.flatMap(row => { const parsed = TranscriptEventSchema.safeParse(row.payload); return parsed.success ? [parsed.data] : []; });
  const after = settledTranscriptAfter(transcript);
  if (after <= cursor) return;
  await store.appendConversationHistory(ownerId, sessionId, { sourceKey: HISTORY_SOURCE, after,
    entries: legacyHistoryEntries(transcript.filter(event => event.seq <= after), original.session_kind) });
}

/** Keep the original transcript and canonical evidence together without dispatching another run. */
export async function appendLegacyBookSessionMessages(store: GeneralAgentStore, ...args: Parameters<typeof appendManualSessionMessages>): Promise<void> {
  await appendManualSessionMessages(...args);
  const sessionId = args[1];
  const original = (await store.pool.query<{ owner_user_id: string }>("SELECT owner_user_id FROM agent_session WHERE slug=$1 AND general_contract_version=1", [sessionId])).rows[0];
  if (original?.owner_user_id) await syncCanonicalBookHistory(store, original.owner_user_id, sessionId);
}

/** Original legacy URLs permit ownerless history; the first real writer supplies its owner.
 * This compatibility claim is only for legacy rows/evidence, never an ownerless private General session.
 */
async function claimIdleLegacySessionOwner(store: GeneralAgentStore, root: string, ownerId: string, sessionId: string): Promise<void> {
  const row = (await store.pool.query<{ owner_user_id: string | null; general_contract_version: number | null }>(
    "SELECT owner_user_id,general_contract_version FROM agent_session WHERE slug=$1", [sessionId])).rows[0];
  if (row) {
    if (row.owner_user_id === null && row.general_contract_version !== 1) await store.pool.query(
      "UPDATE agent_session SET owner_user_id=$2 WHERE slug=$1 AND owner_user_id IS NULL AND general_contract_version IS DISTINCT FROM 1", [sessionId, ownerId]);
    return;
  }
  const transcript = await readTranscriptEvents(root, sessionId);
  if (!transcript.length) return; // A missing ID alone must not manufacture a conversation.
  let bookId: string | null = null, sessionKind = "", title = "";
  for (const event of transcript) {
    if (event.type === "session_created" || event.type === "session_metadata_updated") {
      if ("bookId" in event && event.bookId !== undefined) bookId = event.bookId;
      if (event.sessionKind !== undefined) sessionKind = event.sessionKind;
      if (event.title !== undefined) title = event.title ?? "";
    } else if (event.type === "request_started" && !sessionKind && event.sessionKind) sessionKind = event.sessionKind;
  }
  // Same COALESCE first-owner rule as ensureAgentSession, with no metadata changes
  // on conflict and no way to take an already-owned or canonical private row.
  await store.pool.query(`INSERT INTO agent_session(slug,owner_user_id,book_id,session_kind,title)
    SELECT $1,$2,$3,$4,$5 WHERE EXISTS(SELECT 1 FROM agent_session_event WHERE session_id=$1)
    ON CONFLICT(slug) DO UPDATE SET owner_user_id=COALESCE(agent_session.owner_user_id,EXCLUDED.owner_user_id)
    WHERE agent_session.owner_user_id IS NULL AND agent_session.general_contract_version IS DISTINCT FROM 1`,
    [sessionId, ownerId, bookId, sessionKind, title]);
}

/** Caller must hold withIdleAgentSession. No second lock or model is started. */
export async function promoteIdleLegacyBookSession(store: GeneralAgentStore, root: string, ownerId: string, sessionId: string): Promise<void> {
  await claimIdleLegacySessionOwner(store, root, ownerId, sessionId);
  if (await store.sessionProtocol(ownerId, sessionId) === "general") { await syncCanonicalBookHistory(store, ownerId, sessionId); return; }
  const original = (await store.pool.query<{ session_kind: SessionKind }>("SELECT session_kind FROM agent_session WHERE slug=$1 AND owner_user_id=$2", [sessionId, ownerId])).rows[0];
  const transcript = await readTranscriptEvents(root, sessionId);
  const after = settledTranscriptAfter(transcript);
  const messages = restoreAgentMessagesFromTranscriptEvents(transcript.filter(event => event.seq <= after), original?.session_kind);
  const entries = legacyHistoryEntries(transcript.filter(event => event.seq <= after), original?.session_kind);
  await store.promoteSession(ownerId, sessionId, { messages, events: entries.flatMap(entry => entry.events), tools: entries.flatMap(entry => entry.tools), source: { key: HISTORY_SOURCE, after } });
  // An explicit/background producer is independent of the old model queue and may
  // have completed while the initial transcript snapshot was being read.
  await syncCanonicalBookHistory(store, ownerId, sessionId);
}

/** Import the original identity and history once, after its original queue is idle. */
export async function promoteLegacyBookSession(store: GeneralAgentStore, root: string, ownerId: string, sessionId: string): Promise<void> {
  await withIdleAgentSession(root, sessionId, () => promoteIdleLegacyBookSession(store, root, ownerId, sessionId));
}

/** Prefer the caller's actual old conversation; never create an empty replacement. */
export async function prepareLegacyBookConversation(store: GeneralAgentStore, root: string, ownerId: string, bookId: string,
  preferredSessionId?: string): Promise<string | undefined> {
  let sessionId = preferredSessionId;
  if (!sessionId) {
    const existing = await store.interactionSession(ownerId, { kind: "book", id: bookId });
    if (existing) return existing;
    sessionId = (await store.pool.query<{ id: string }>(`SELECT slug AS id FROM agent_session WHERE (owner_user_id=$1 OR (owner_user_id IS NULL AND general_contract_version IS DISTINCT FROM 1)) AND book_id=$2
      AND session_kind='book' ORDER BY updated_at DESC,id DESC LIMIT 1`, [ownerId, bookId])).rows[0]?.id;
  }
  if (sessionId) await promoteLegacyBookSession(store, root, ownerId, sessionId);
  return sessionId;
}

type LegacyService = Pick<GeneralAgentService, "store" | "attachments" | "notify">;
export async function continueCanonicalBookSession(options: {
  service: LegacyService; root: string; ownerId: string; input: Omit<AgentMessageInput, "parts">; instruction: string;
  attachments: readonly AgentSessionAttachment[];
  resourceRefs?: readonly ResourceRef[];
  onAccepted?: (receipt: { runId: string; messageId: string; status: string }) => Promise<void>;
  onEvent?: (event: PublicEvent) => void | Promise<void>;
}): Promise<AgentSessionResult> {
  const { service, ownerId } = options, sessionId = options.input.sessionId;
  const parts: AgentMessageInput["parts"] = [{ type: "text", text: options.instruction }];
  for (const file of options.attachments) {
    const bytes = file.storedPath ? Buffer.from(await readFileBinary(resolve(options.root, file.storedPath)))
      : file.image ? Buffer.from(file.image.data, "base64") : Buffer.from(file.text ?? "", "utf8");
    const attachment = await service.attachments.upload(ownerId, sessionId, {
      clientUploadId: legacyMessageId(options.input.messageId, file.id), filename: file.filename,
      stream: (async function* () { yield bytes; })(),
    });
    parts.push({ type: "resource", ref: { kind: "attachment", id: attachment.id, revision: attachment.revision } });
  }
  parts.push(...(options.resourceRefs ?? []).map(ref => ({ type: "resource" as const, ref })));
  const input = { ...options.input, parts };
  let cursor = 0;
  const waiting = (await service.store.pool.query<{ slug: string; checkpoint: { question?: { questionId: string; revision: number; state: string; action?: unknown } } }>(
    "SELECT slug,checkpoint FROM agent_run WHERE owner_id=$1 AND session_id=$2 AND status='waiting_user' AND NOT cancel_requested ORDER BY created_at DESC LIMIT 1", [ownerId, sessionId])).rows[0];
  const question = waiting?.checkpoint.question;
  // Free text answers a plain question; an approval action always needs its
  // explicit existing domain command and must never be inferred from text.
  const receipt = question?.state === "pending" && !question.action
    ? { ...await service.store.answerQuestion(ownerId, waiting!.slug, question.questionId, question.revision, input), messageId: input.messageId }
    : await service.store.submitMessage(ownerId, input);
  // Replayed HTTP requests need the same tool/card receipts even when the run
  // already finished before this caller connected. Only this run is projected.
  cursor = Number((await service.store.pool.query("SELECT COALESCE(min(seq)-1,0) AS cursor FROM agent_public_event WHERE owner_id=$1 AND session_id=$2 AND run_id=$3",
    [ownerId, sessionId, receipt.runId])).rows[0]?.cursor ?? 0);
  await options.onAccepted?.(receipt);
  service.notify();
  const drainEvents = async () => {
    while (true) {
      const events = await service.store.readEvents(ownerId, sessionId, cursor);
      for (const event of events) { cursor = event.seq; if (event.runId === receipt.runId) await options.onEvent?.(event); }
      if (events.length < 500) return;
    }
  };
  while (true) {
    await drainEvents();
    const run = (await service.store.pool.query<{ status: string; summary: string }>(
      "SELECT status,summary FROM agent_run WHERE slug=$1 AND owner_id=$2 AND session_id=$3", [receipt.runId, ownerId, sessionId])).rows[0];
    if (!run) throw new GeneralAgentError("NOT_FOUND", "任务不存在", 404);
    if (!["queued", "running", "cancelling", "waiting_resources"].includes(run.status)) {
      await drainEvents();
      const final = (await service.store.pool.query<{ checkpoint: { messages?: AgentMessage[]; question?: { question?: string; state?: string } } }>(
        "SELECT checkpoint FROM agent_run WHERE slug=$1 AND owner_id=$2 AND session_id=$3", [receipt.runId, ownerId, sessionId])).rows[0];
      const messages = generalExecutionMessages(final?.checkpoint.messages ?? []);
      let latestUser = messages.length - 1;
      while (latestUser >= 0 && messages[latestUser]?.role !== "user") latestUser--;
      const responseText = messages.slice(latestUser + 1).filter(message => message.role === "assistant")
        .map(message => text((message as { content?: unknown }).content)).filter(Boolean).join("\n");
      const failure = ["failed", "interrupted", "cancelled"].includes(run.status) ? run.summary : undefined;
      const question = final?.checkpoint.question;
      return { messages, responseText: responseText || (run.status === "waiting_user" && question?.state === "pending" ? question.question ?? run.summary : ""),
        ...(failure ? { errorMessage: failure } : {}) };
    }
    await new Promise<void>(resolve => setTimeout(resolve, 250));
  }
}

/** Read-only projection for a still-open compatibility page after its session was adopted. */
export async function projectCanonicalBookSession(store: GeneralAgentStore, ownerId: string, session: BookSession): Promise<BookSession> {
  const canonical = await store.pool.query("SELECT slug FROM agent_session WHERE slug=$1 AND owner_user_id=$2 AND general_contract_version=1", [session.sessionId, ownerId]);
  if (!canonical.rowCount) return session;
  await syncCanonicalBookHistory(store, ownerId, session.sessionId);
  const visible = new Map<string, BookSession["messages"][number]>();
  const toolRuns = new Map<string, NonNullable<BookSession["messages"][number]["toolExecutions"]>>();
  const lastAssistant = new Map<string, string>();
  let cursor = 0;
  while (true) {
    const events = await store.readEvents(ownerId, session.sessionId, cursor);
    for (const event of events) {
      cursor = event.seq;
      if (event.type === "message") {
        visible.set(event.payload.messageId, { id: event.payload.messageId, role: event.payload.role,
          content: event.payload.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"), timestamp: event.payload.presentation?.timestamp ?? Date.parse(event.createdAt),
          ...(event.payload.sender?.id ? { senderId: event.payload.sender.id } : {}), ...(event.payload.sender?.name ? { senderName: event.payload.sender.name } : {}) });
        if (event.payload.role === "assistant") lastAssistant.set(event.runId, event.payload.messageId);
      }
      if (event.type !== "tool") continue;
      const calls = toolRuns.get(event.runId) ?? [];
      const payload = event.payload, index = calls.findIndex(call => call.id === payload.callId);
      const done = !["prepared", "executing"].includes(payload.status);
      const receipt = done ? await store.readToolReceipt(ownerId, session.sessionId, event.runId, payload.callId).catch(() => undefined) : undefined;
      const originalExecution = (receipt?.receipt as { legacyExecution?: Record<string, unknown> })?.legacyExecution;
      const details = (receipt?.receipt as { details?: unknown })?.details;
      const args = receipt?.args ?? (receipt?.receipt as { args?: unknown })?.args;
      const call = { ...(originalExecution ?? {}), id: payload.callId, tool: payload.name, label: payload.label, status: done ? payload.status === "succeeded" ? "completed" as const : "error" as const : "running" as const,
        ...(details !== undefined ? { details } : {}), ...(args && typeof args === "object" ? { args: args as Record<string, unknown> } : {}),
        ...(typeof originalExecution?.result === "string" ? { result: originalExecution.result } : payload.summary ? { result: payload.summary } : {}), startedAt: Date.parse(event.createdAt), ...(done ? { completedAt: Date.parse(event.createdAt) } : {}) };
      if (index >= 0) calls[index] = call; else calls.push(call);
      toolRuns.set(event.runId, calls);
    }
    if (events.length < 500) break;
  }
  for (const [runId, calls] of toolRuns) {
    const id = lastAssistant.get(runId) ?? `${runId}:tools`;
    const message = visible.get(id) ?? { id, role: "assistant" as const, content: "", timestamp: calls[0]?.startedAt ?? Date.now() };
    visible.set(id, { ...message, toolExecutions: calls });
  }
  return { ...session, messages: [...visible.values()].sort((a, b) => a.timestamp - b.timestamp) };
}

export async function cancelCanonicalBookSession(store: GeneralAgentStore, ownerId: string, sessionId: string): Promise<boolean> {
  const canonical = await store.pool.query("SELECT slug FROM agent_session WHERE slug=$1 AND owner_user_id=$2 AND general_contract_version=1", [sessionId, ownerId]);
  if (!canonical.rowCount) return false;
  const runs = await store.pool.query("SELECT slug FROM agent_run WHERE owner_id=$1 AND session_id=$2 AND status IN ('queued','running','cancelling','waiting_user','waiting_external','waiting_resources')", [ownerId, sessionId]);
  for (const run of runs.rows) await store.requestCancel(ownerId, run.slug);
  return Boolean(runs.rowCount);
}

export type CanonicalLegacyJob = { kind: "general-agent"; sessionId: string; runId: string; messageId: string };
export async function recoverCanonicalLegacyJob(store: GeneralAgentStore, ownerId: string, ref: CanonicalLegacyJob) {
  await store.sessionProtocol(ownerId, ref.sessionId);
  const row = (await store.pool.query<{ status: string; summary: string; checkpoint: { messages?: AgentMessage[] } }>(
    "SELECT status,summary,checkpoint FROM agent_run WHERE slug=$1 AND owner_id=$2 AND session_id=$3", [ref.runId, ownerId, ref.sessionId])).rows[0];
  if (!row) throw new GeneralAgentError("NOT_FOUND", "任务不存在", 404);
  if (["queued", "running", "cancelling", "waiting_resources"].includes(row.status)) return { status: "running" };
  const messages = generalExecutionMessages(row.checkpoint.messages ?? []);
  let lastUser = messages.length - 1;
  while (lastUser >= 0 && messages[lastUser]?.role !== "user") lastUser--;
  const response = messages.slice(lastUser + 1).filter(message => message.role === "assistant").map(message => text((message as { content?: unknown }).content)).filter(Boolean).join("\n");
  // The exact run above establishes owner/session authority; tool rows belong to
  // that immutable run, as in Store.readToolReceipt.
  const tools = (await store.pool.query("SELECT slug,tool,status,receipt,input,created_at,updated_at FROM agent_tool_call WHERE run_id=$1 ORDER BY created_at,id", [ref.runId])).rows;
  const session = (await store.pool.query("SELECT session_kind,book_id FROM agent_session WHERE slug=$1 AND owner_user_id=$2", [ref.sessionId, ownerId])).rows[0];
  const toolExecutions = tools.map(call => ({ id: call.slug, tool: call.tool, label: call.tool, args: call.input,
    status: call.status === "succeeded" ? "completed" : "error", details: call.receipt?.details,
    startedAt: Date.parse(call.created_at), completedAt: Date.parse(call.updated_at) }));
  const failure = ["failed", "cancelled", "interrupted"].includes(row.status);
  return { status: "completed", httpStatus: failure ? 502 : 200, response: { response: response || (failure ? row.summary : ""),
    ...(failure ? { error: { code: "AGENT_ACTION_FAILED", message: row.summary } } : {}),
    session: { sessionId: ref.sessionId, sessionKind: session.session_kind, ...(session.book_id ? { activeBookId: session.book_id } : {}) },
    details: { generalRunId: ref.runId, toolExecutions } } };
}
