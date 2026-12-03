import { TERMINAL_RUN_STATUSES, type AgentInteractionBinding, type GeneralSessionSnapshot, type PublicEvent, type RunStatus } from "./general-agent-contracts";

type Message = Extract<PublicEvent, { type: "message" }>["payload"] & { runId: string; order: number; createdAt?: string };
type Tool = Extract<PublicEvent, { type: "tool" }>["payload"] & { runId: string; order: number; createdAt?: string };
type Question = Extract<PublicEvent, { type: "question" }>["payload"];
type Progress = Extract<PublicEvent, { type: "status" }>["payload"]["progress"];
export interface GeneralAgentState {
  sessionId: string; cursor: number; historyCursor?: number | null; messages: Message[]; tools: Record<string, Tool>; questions: Record<string, Question>;
  runs: Record<string, { id: string; status: RunStatus; summary: string; cancelRequested: boolean; progress?: Progress; since?: string }>;
  artifacts: GeneralSessionSnapshot["artifacts"]; attachments: GeneralSessionSnapshot["attachments"];
  bindings?: AgentInteractionBinding[];
  inputs: GeneralSessionSnapshot["messages"]; applied: Record<string, "current_turn" | "next_task">;
  activities: Record<string, string>;
  workTeamRevision?: number;
  liveWorkTeamTasks?: Record<string, { teamId: string; taskId: string; status: string; summary: string; role?: string; childSessionId?: string }>;
  seen: Set<string>; buffered: Record<number, PublicEvent>; cancelling: Set<string>;
}
export function emptyGeneralAgentState(sessionId: string): GeneralAgentState {
  return { sessionId, cursor: 0, messages: [], tools: {}, questions: {}, runs: {}, artifacts: [], attachments: [], bindings: [], inputs: [], applied: {}, activities: {}, seen: new Set(), buffered: {}, cancelling: new Set() };
}
const upsert = <T>(items: T[], value: T, key: (item: T) => string) => items.some(item => key(item) === key(value))
  ? items.map(item => key(item) === key(value) ? value : item) : [...items, value];

function applyEvent(state: GeneralAgentState, event: PublicEvent): GeneralAgentState {
  const next = { ...state, cursor: event.seq, seen: new Set(state.seen).add(event.eventId) };
  // Current activity follows event order; timeline order stays at each record's first event.
  let activity: string | undefined;
  if (event.type === "status") activity = event.payload.progress
    ? `${event.payload.progress.label} ${event.payload.progress.current} / ${event.payload.progress.total}` : event.payload.summary;
  if (event.type === "tool") activity = event.payload.summary ? `${event.payload.label} · ${event.payload.summary}` : event.payload.label;
  if (event.type === "message" && event.payload.role === "assistant") {
    const chars = event.payload.parts.reduce((count, part) => count + (part.type === "text" ? part.text.length : 0), 0);
    if (chars) activity = `正在输出回复 · 已输出 ${chars} 字`;
  }
  if (activity !== undefined) next.activities = { ...state.activities, [event.runId]: state.cancelling.has(event.runId) ? "正在停止" : activity };
  switch (event.type) {
    case "message": next.messages = upsert(state.messages, { ...event.payload, runId: event.runId,
      createdAt: state.messages.find(item => item.messageId === event.payload.messageId)?.createdAt ?? event.createdAt,
      order: state.messages.find(item => item.messageId === event.payload.messageId)?.order ?? event.seq }, item => item.messageId); break;
    case "tool": next.tools = { ...state.tools, [`${event.runId}:${event.payload.callId}`]: {
      ...state.tools[`${event.runId}:${event.payload.callId}`], ...event.payload, runId: event.runId,
      summary: event.payload.summary,
      createdAt: state.tools[`${event.runId}:${event.payload.callId}`]?.createdAt ?? event.createdAt,
      order: state.tools[`${event.runId}:${event.payload.callId}`]?.order ?? event.seq,
    } }; break;
    case "artifact": next.artifacts = upsert(state.artifacts, event.payload.artifact, item => `${item.id}:${item.revision}`); break;
    case "question": {
      if (!event.payload.state || event.payload.state === "pending") next.questions = { ...state.questions, [event.runId]: event.payload };
      else if (state.questions[event.runId]?.questionId === event.payload.questionId
        && state.questions[event.runId]?.revision === event.payload.revision) {
        next.questions = { ...state.questions }; delete next.questions[event.runId];
      }
      break;
    }
    case "input_applied": next.applied = { ...state.applied, [event.payload.messageId]: event.payload.appliedTo }; break;
    case "status": {
      const terminal = TERMINAL_RUN_STATUSES.has(event.payload.status);
      const cancelling = state.cancelling.has(event.runId) && !terminal;
      const previous = state.runs[event.runId];
      // 活动行的计时起点：本轮首次进入执行态的事件时间；持续执行期间保留，回到终态即去掉。
      const since = terminal ? undefined
        : previous && !TERMINAL_RUN_STATUSES.has(previous.status) ? previous.since : event.createdAt;
      next.runs = { ...state.runs, [event.runId]: { id: event.runId, status: cancelling ? "cancelling" : event.payload.status,
        summary: cancelling ? "正在停止" : event.payload.summary, cancelRequested: cancelling || event.payload.status === "cancelling", progress: event.payload.progress,
        ...(since ? { since } : {}) } };
      if (terminal) { next.cancelling = new Set(state.cancelling); next.cancelling.delete(event.runId); }
      if (terminal) { next.questions = { ...state.questions }; delete next.questions[event.runId]; }
    }
  }
  return next;
}

export function generalInputStatus(state: GeneralAgentState, messageId: string): "pending" | "cancelled" | "current_turn" | "next_task" {
  const input = state.inputs.find(item => item.messageId === messageId);
  if (input?.state === "cancelled") return "cancelled";
  if (state.applied[messageId]) return state.applied[messageId]!;
  if (input?.state === "applied") return "current_turn";
  const message = state.messages.find(item => item.messageId === messageId);
  return message && state.runs[message.runId]?.status === "cancelled" ? "cancelled" : "pending";
}

export function generalAgentTimeline(state: GeneralAgentState) {
  return [
    ...state.messages.map(message => ({ ...message, kind: "message" as const })),
    ...Object.values(state.tools).map(tool => ({ ...tool, kind: "tool" as const })),
  ].sort((a, b) => a.order - b.order);
}

export function generalRunActivity(state: GeneralAgentState, runId: string): string {
  const run = state.runs[runId];
  if (run?.status === "cancelling" || run?.cancelRequested) return "正在停止";
  if (run?.status === "waiting_resources") {
    const failed = failedRunAttachments(state, runId);
    if (failed.length) return `《${failed[0]!.filename}》解析失败：${failed[0]!.message}`;
    const references = state.messages.filter(message => message.runId === runId && message.role === "user")
      .flatMap(message => message.parts.flatMap(part => part.type === "resource" && part.ref.kind === "attachment" ? [part.ref] : []));
    const pending = state.attachments.find(attachment => attachment.status !== "ready" && attachment.status !== "failed"
      && references.some(ref => ref.id === attachment.id && ref.revision === attachment.revision));
    if (pending) return `${pending.status === "parsing" ? "正在解析" : pending.status === "uploading" ? "正在上传" : "等待解析"}《${pending.filename}》`;
  }
  return state.activities[runId] || run?.summary || "已接收，等待执行";
}

/** 等附件任务里已解析失败的附件（含原因原文）：失败必须露出可重试的
 * 入口，而不是永远转圈（2026-10-27 拆书卡死事故）。 */
function failedRunAttachments(state: GeneralAgentState, runId: string) {
  const references = state.messages.filter(message => message.runId === runId && message.role === "user")
    .flatMap(message => message.parts.flatMap(part => part.type === "resource" && part.ref.kind === "attachment" ? [part.ref] : []));
  return state.attachments.filter(attachment => attachment.status === "failed"
    && references.some(ref => ref.id === attachment.id && ref.revision === attachment.revision))
    .map(attachment => ({ id: attachment.id, revision: attachment.revision, filename: attachment.filename, message: attachment.error?.message ?? "原因未知" }));
}

export function activeGeneralRun(state: GeneralAgentState | null) {
  return Object.values(state?.runs ?? {}).filter(run => ["queued", "waiting_resources", "running", "waiting_external", "cancelling"].includes(run.status)).at(-1);
}

export interface AgentInteractionActivity {
  running: boolean; message: string; since?: string; onStop?: () => void; stopping?: boolean;
  controlOwner?: "conversation" | "business";
  /** 等附件任务出现解析失败：等待条降级为失败态，携带可重试的附件清单。 */
  attention?: { kind: "attachment_failed"; items: { id: string; revision: number; filename: string; message: string }[] };
}

export function generalInteractionActivity(state: GeneralAgentState | null, cancel: (runId: string) => void, external?: AgentInteractionActivity): AgentInteractionActivity | undefined {
  const run=activeGeneralRun(state);
  // The professional workflow owns its pause/review state while the dispatch run observes it.
  if (external && (!run || run.status==="waiting_external" || external.running)) return external;
  return run ? { running: true,controlOwner: "conversation",message: generalRunActivity(state!,run.id),since: run.since,stopping: run.cancelRequested,
    onStop: () => cancel(run.id),
    ...(run.status === "waiting_resources" && failedRunAttachments(state!, run.id).length
      ? { attention: { kind: "attachment_failed" as const, items: failedRunAttachments(state!, run.id) } } : {}) } : external;
}

/** Apply ephemeral live streaming updates (text/status/tool progress) without advancing durable cursor. */
export function receiveLiveGeneralEvent(state: GeneralAgentState, live:
  | { kind: "message"; runId: string; messageId: string; text: string; sender?: { id: string; name: string; avatar?: string } }
  | { kind: "status"; runId: string; summary: string }
  | { kind: "tool"; runId: string; callId: string; name: string; label: string; summary: string }
  | { kind: "thinking"; runId: string; text: string; delta?: string }
  | { kind: "work_team"; teamId: string; taskId: string; status: string; summary: string; role?: string; childSessionId?: string }): GeneralAgentState {
  if (live.kind === "work_team") {
    return {
      ...state,
      workTeamRevision: (state.workTeamRevision ?? 0) + 1,
      liveWorkTeamTasks: {
        ...(state.liveWorkTeamTasks ?? {}),
        [live.taskId]: {
          teamId: live.teamId,
          taskId: live.taskId,
          status: live.status,
          summary: live.summary,
          ...(live.role ? { role: live.role } : {}),
          ...(live.childSessionId ? { childSessionId: live.childSessionId } : {}),
        },
      },
    };
  }
  if (live.kind === "status") {
    const activity = state.cancelling.has(live.runId) ? "正在停止" : live.summary;
    return { ...state, activities: { ...state.activities, [live.runId]: activity } };
  }
  if (live.kind === "tool") {
    const key = `${live.runId}:${live.callId}`;
    const existing = state.tools[key];
    if (!existing || existing.status !== "executing") return state;
    return {
      ...state,
      activities: { ...state.activities, [live.runId]: state.cancelling.has(live.runId) ? "正在停止" : `${live.label} · ${live.summary}` },
      tools: { ...state.tools, [key]: { ...existing, summary: live.summary } },
    };
  }
  if (live.kind === "message") {
    const existing = state.messages.find(item => item.messageId === live.messageId);
    if (existing?.final) return state;
    const order = existing?.order ?? state.cursor + 0.5;
    const updated: Message = {
      messageId: live.messageId,
      role: "assistant",
      parts: [{ type: "text", text: live.text }],
      final: false,
      ...(live.sender ? { sender: live.sender } : existing?.sender ? { sender: existing.sender } : {}),
      runId: live.runId,
      order,
      ...(existing?.createdAt ? { createdAt: existing.createdAt } : {}),
    };
    const activity = state.cancelling.has(live.runId) ? "正在停止" : `正在输出回复 · 已输出 ${live.text.length} 字`;
    return {
      ...state,
      messages: upsert(state.messages, updated, item => item.messageId),
      activities: { ...state.activities, [live.runId]: activity },
    };
  }
  return state;
}

/** Advance only over contiguous, session-owned events. A transport reconnect
 * starts from cursor, never from the highest out-of-order event received. */
export function receiveGeneralEvent(state: GeneralAgentState, event: PublicEvent): GeneralAgentState {
  if (event.sessionId !== state.sessionId || event.seq <= state.cursor || state.seen.has(event.eventId)) return state;
  let next = { ...state, buffered: { ...state.buffered, [event.seq]: event } };
  while (next.buffered[next.cursor + 1]) {
    const pending = next.buffered[next.cursor + 1]!;
    const buffered = { ...next.buffered }; delete buffered[pending.seq];
    next = { ...applyEvent(next, pending), buffered };
  }
  return next;
}

export function hydrateGeneralSnapshot(state: GeneralAgentState, snapshot: GeneralSessionSnapshot): GeneralAgentState {
  if (state.sessionId !== snapshot.sessionId || snapshot.cursor < state.cursor) return state;
  let next = emptyGeneralAgentState(snapshot.sessionId);
  for (const event of [...snapshot.events].sort((a, b) => a.seq - b.seq)) next = snapshot.projected ? applyEvent(next, event) : receiveGeneralEvent(next, event);
  if (snapshot.projected) next.cursor = snapshot.cursor;
  next.historyCursor = snapshot.historyCursor;
  if (next.cursor !== snapshot.cursor) throw new Error("会话事件不完整，请重新连接");
  next.inputs = snapshot.messages; next.attachments = snapshot.attachments; next.artifacts = snapshot.artifacts; next.bindings = snapshot.bindings ?? [];
  // 快照的 runs 没有计时起点：回放事件已算出 since，活动中的运行要保留（进度同理），别让重建抹掉。
  next.runs = Object.fromEntries(snapshot.runs.map(run => {
    const replayed = next.runs[run.id];
    return [run.id, { ...run,
      ...(replayed?.status === run.status ? { progress: replayed?.progress } : {}),
      ...(replayed?.since && !TERMINAL_RUN_STATUSES.has(run.status) ? { since: replayed.since } : {}) }];
  }));
  next.cancelling = new Set([...state.cancelling].filter(id => !TERMINAL_RUN_STATUSES.has(next.runs[id]?.status ?? "queued")));
  for (const id of next.cancelling) if (next.runs[id]) next.runs[id] = { ...next.runs[id]!, status: "cancelling", summary: "正在停止", cancelRequested: true };
  // A reconnect snapshot covers only the newest page. Retain already loaded history.
  if (snapshot.projected && state.cursor > 0) {
    const merge = <T>(old: T[], current: T[], key: (item: T) => string) => [...new Map([...old,...current].map(item => [key(item),item])).values()];
    next.messages = merge(state.messages,next.messages,item=>item.messageId);
    next.inputs = merge(state.inputs,next.inputs,item=>item.messageId);
    next.artifacts = merge(state.artifacts,next.artifacts,item=>`${item.id}:${item.revision}`);
    next.bindings = [...new Map([...(state.bindings ?? []), ...(next.bindings ?? [])].map(binding => [`${binding.kind}:${binding.id}`, binding])).values()];
    next.tools = {...state.tools,...next.tools}; next.runs = {...state.runs,...next.runs};
    next.applied = {...state.applied,...next.applied};
    if(state.historyCursor===null || typeof state.historyCursor==="number" && (next.historyCursor==null || state.historyCursor<next.historyCursor))next.historyCursor=state.historyCursor;
  }
  for (const event of Object.values(state.buffered)) next = receiveGeneralEvent(next, event);
  return next;
}

export function confirmGeneralCancellation(state: GeneralAgentState, runId: string, status: RunStatus): GeneralAgentState {
  const run = state.runs[runId]; if (!run) return state;
  if (TERMINAL_RUN_STATUSES.has(run.status) && !TERMINAL_RUN_STATUSES.has(status)) return state;
  const cancelling = new Set(state.cancelling);
  if (status === "cancelling") cancelling.add(runId); else cancelling.delete(runId);
  return { ...state, cancelling, activities: { ...state.activities, [runId]: status === "cancelling" ? "正在停止" : "已停止" }, runs: { ...state.runs, [runId]: { ...run, status, cancelRequested: true,
    summary: status === "cancelling" ? "正在停止" : status === "cancelled" ? "已停止" : run.summary } } };
}

/** Older pages never overwrite newer stream state or advance its replay cursor. */
export function prependGeneralHistory(state: GeneralAgentState, snapshot: GeneralSessionSnapshot): GeneralAgentState {
  if (state.sessionId !== snapshot.sessionId) return state;
  const older = hydrateGeneralSnapshot(emptyGeneralAgentState(state.sessionId), snapshot);
  const merge = <T>(before: T[], current: T[], key: (item: T) => string) => [...new Map([...before,...current].map(item => [key(item),item])).values()];
  return { ...state, historyCursor: snapshot.historyCursor,
    messages: merge(older.messages,state.messages,item => item.messageId),
    tools: { ...older.tools,...state.tools }, runs: { ...older.runs,...state.runs },
    inputs: merge(older.inputs,state.inputs,item => item.messageId), applied: { ...older.applied,...state.applied },
    artifacts: merge(older.artifacts,state.artifacts,item => `${item.id}:${item.revision}`),
  };
}
