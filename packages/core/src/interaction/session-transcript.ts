import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { TranscriptEventSchema, type TranscriptEvent } from "./session-transcript-schema.js";
import type { SessionKind, TranscriptRole } from "./session-transcript-schema.js";
import {
  readAgentSessionEvents, nextAgentSessionSeq, appendAgentSessionEvents,
  agentSessionAppendCursor,
  type StoredTranscriptEvent,
} from "../db/agent-session-store.js";

/**
 * 会话记录（transcript）—— **存库，不再落磁盘**。
 *
 * ── 原来是什么样 ──
 *
 * `.skoob/sessions/<id>.jsonl`，一个会话一个文件，追加写。它不是缓存：
 * agent-session 靠这些事件恢复上下文，没有它对话就断了记忆。放磁盘的后果
 * 三条都踩：换台机器聊天记录全没有；所有用户的会话堆在同一个目录里，谁都能读；
 * 删一个文件就永久丢一段对话，没有任何记录。
 *
 * ── 为什么函数签名保留 projectRoot ──
 *
 * 它已经用不上了，但几十个调用点都在传。保留形参、内部忽略，比改一遍所有
 * 调用点安全——那种大范围改动一旦漏一处，漏的地方不会报错，只会静默走错路。
 * 后续可以逐步清掉。
 */
const appendQueues = new Map<string, Promise<void>>();

export async function readTranscriptEvents(
  _projectRoot: string,
  sessionId: string,
): Promise<TranscriptEvent[]> {
  const rows = await readAgentSessionEvents(sessionId);
  const events: TranscriptEvent[] = [];
  for (const row of rows) {
    // 库里存的是整份事件体；形状变过的老事件解析不了就跳过，不让一条毁掉整段。
    const parsed = TranscriptEventSchema.safeParse(row);
    if (parsed.success) events.push(parsed.data);
  }
  return events.sort((a, b) => a.seq - b.seq);
}

export async function nextTranscriptSeq(_projectRoot: string, sessionId: string): Promise<number> {
  return nextAgentSessionSeq(sessionId);
}

export async function appendTranscriptEvent(
  projectRoot: string,
  event: TranscriptEvent,
): Promise<void> {
  await appendTranscriptEvents(projectRoot, event.sessionId, () => [event]);
}

export async function appendTranscriptEvents(
  projectRoot: string,
  sessionId: string,
  buildEvents: (context: {
    /** 会话是否已写过 session_created（追加路径唯一需要的存在性判断）。 */
    readonly hasSessionCreated: boolean;
    readonly nextSeq: number;
  }) => ReadonlyArray<TranscriptEvent> | Promise<ReadonlyArray<TranscriptEvent>>,
): Promise<TranscriptEvent[]> {
  /*
   * 串行队列留着。
   *
   * 表上 (session_id, seq) 是主键，撞了会被 ON CONFLICT 吃掉——那意味着**丢事件**，
   * 不是「安全地忽略」。队列保证同一会话内 nextSeq 不会被两个并发写算成同一个数。
   */
  const key = `${projectRoot}:${sessionId}`;
  const previous = appendQueues.get(key) ?? Promise.resolve();
  let result: TranscriptEvent[] = [];

  const next = previous.then(async () => {
    // 与会话长度无关的游标查询（max seq + session_created 是否存在），不拉任何事件行。
    const { nextSeq, hasSessionCreated } = await agentSessionAppendCursor(sessionId);
    const built = await buildEvents({ hasSessionCreated, nextSeq });
    result = built.map((event) => TranscriptEventSchema.parse(event));
    if (result.length === 0) return;
    await appendAgentSessionEvents(sessionId, result as unknown as ReadonlyArray<StoredTranscriptEvent>);
  });

  const tail = next.catch(() => undefined);
  appendQueues.set(key, tail);
  // 队列空闲（没有更晚的写排在后面）就删掉条目：此前每个会话永久占一项，进程内无界增长。
  void tail.then(() => {
    if (appendQueues.get(key) === tail) appendQueues.delete(key);
  });
  await next;
  return result;
}

function transcriptRoleForMessage(message: AgentMessage): TranscriptRole | null {
  if (!message || typeof message !== "object" || !("role" in message)) return null;
  const role = (message as { role?: unknown }).role;
  return role === "user" || role === "assistant" || role === "toolResult" || role === "system"
    ? role
    : null;
}

function messageTimestamp(message: AgentMessage): number {
  if (message && typeof message === "object") {
    const timestamp = (message as { timestamp?: unknown }).timestamp;
    if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp >= 0) {
      return Math.floor(timestamp);
    }
  }
  return Date.now();
}

function toolCallIdForMessage(message: AgentMessage): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  if ((message as { role?: unknown }).role === "toolResult") {
    const toolCallId = (message as { toolCallId?: unknown }).toolCallId;
    return typeof toolCallId === "string" && toolCallId.length > 0 ? toolCallId : undefined;
  }

  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  const block = content.find(
    (item): item is { type: "toolCall"; id: string } =>
      !!item &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === "toolCall" &&
      typeof (item as { id?: unknown }).id === "string",
  );
  return block?.id;
}

export async function appendManualSessionMessages(
  projectRoot: string,
  sessionId: string,
  messages: ReadonlyArray<AgentMessage>,
  input = "",
  options: {
    readonly sessionKind?: SessionKind;
    readonly legacyDisplay?: {
      readonly thinking?: string;
      readonly toolExecutions?: readonly unknown[];
    };
  } = {},
): Promise<void> {
  const persistedMessages = messages
    .map((message) => ({ message, role: transcriptRoleForMessage(message) }))
    .filter((entry): entry is { message: AgentMessage; role: TranscriptRole } => entry.role !== null);
  if (persistedMessages.length === 0) return;

  const requestId = randomUUID();
  await appendTranscriptEvents(projectRoot, sessionId, ({ nextSeq }) => {
    let seq = nextSeq;
    const events: TranscriptEvent[] = [{
      type: "request_started",
      version: 1,
      sessionId,
      requestId,
      seq: seq++,
      timestamp: Date.now(),
      ...(options.sessionKind ? { sessionKind: options.sessionKind } : {}),
      input,
    }];

    let parentUuid: string | null = null;
    let lastAssistantUuid: string | null = null;
    for (const { message, role } of persistedMessages) {
      const uuid = randomUUID();
      const isToolResult = role === "toolResult";
      const toolCallId = toolCallIdForMessage(message);
      const legacyDisplay = role === "assistant" && options.legacyDisplay
        ? {
            ...(options.legacyDisplay.thinking ? { thinking: options.legacyDisplay.thinking } : {}),
            ...(options.legacyDisplay.toolExecutions?.length
              ? { toolExecutions: [...options.legacyDisplay.toolExecutions] }
              : {}),
          }
        : undefined;
      events.push({
        type: "message",
        version: 1,
        sessionId,
        requestId,
        uuid,
        parentUuid: isToolResult && lastAssistantUuid ? lastAssistantUuid : parentUuid,
        seq: seq++,
        role,
        timestamp: messageTimestamp(message),
        ...(toolCallId ? { toolCallId } : {}),
        ...(isToolResult && lastAssistantUuid
          ? { sourceToolAssistantUuid: lastAssistantUuid }
          : {}),
        ...(legacyDisplay && (legacyDisplay.thinking || legacyDisplay.toolExecutions?.length)
          ? { legacyDisplay }
          : {}),
        message,
      });
      if (role === "assistant") lastAssistantUuid = uuid;
      parentUuid = uuid;
    }

    events.push({
      type: "request_committed",
      version: 1,
      sessionId,
      requestId,
      seq,
      timestamp: Date.now(),
    });
    return events;
  });
}
