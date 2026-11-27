import { createBookSession } from "./session.js";
import type { BookSession, CreationStrategy, PlayMode, SessionKind } from "./session.js";
import { appendTranscriptEvents, readTranscriptEvents, appendManualSessionMessages } from "./session-transcript.js";
import { deriveBookSessionFromTranscript } from "./session-transcript-restore.js";
import { listAgentSessions, deleteAgentSession } from "../db/agent-session-store.js";
import { currentUserId } from "../llm/credential-port.js";

/**
 * 从 messages 数组里取第一条 user 消息，裁剪成 ≤20 字的单行字符串。
 * 用于把用户首条提问作为会话标题。
 */
export function extractFirstUserMessageTitle(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if ((message as { role?: unknown }).role !== "user") continue;
    const content = (message as { content?: unknown }).content;
    if (typeof content !== "string") return null;
    const oneLine = content.trim().replace(/\s+/g, " ");
    if (oneLine.length === 0) return null;
    return oneLine.length > 20 ? `${oneLine.slice(0, 20)}…` : oneLine;
  }
  return null;
}

export class SessionAlreadyMigratedError extends Error {
  constructor(sessionId: string, currentBookId: string) {
    super(`Session "${sessionId}" is already bound to book "${currentBookId}"`);
    this.name = "SessionAlreadyMigratedError";
  }
}

export async function loadBookSession(
  projectRoot: string,
  sessionId: string,
): Promise<BookSession | null> {
  // 会话只有一个来源：库里的事件流。没有就是没有。
  return deriveBookSessionFromTranscript(projectRoot, sessionId);
}

async function appendSessionCreatedEvent(
  projectRoot: string,
  session: BookSession,
): Promise<void> {
  await appendTranscriptEvents(projectRoot, session.sessionId, ({ hasSessionCreated, nextSeq }) => {
    if (hasSessionCreated) return [];
    return [{
      type: "session_created",
      version: 1,
      sessionId: session.sessionId,
      seq: nextSeq,
      timestamp: session.createdAt,
      bookId: session.bookId,
      ...(session.sessionKind ? { sessionKind: session.sessionKind } : {}),
      ...(session.playMode ? { playMode: session.playMode } : {}),
      ...(session.creationStrategy ? { creationStrategy: session.creationStrategy } : {}),
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    }];
  });
}

async function appendSessionMetadataUpdatedEvent(
  projectRoot: string,
  sessionId: string,
  metadata: {
    readonly bookId?: string | null;
    readonly sessionKind?: SessionKind;
    readonly playMode?: PlayMode;
    readonly creationStrategy?: CreationStrategy;
    readonly title?: string | null;
    readonly updatedAt: number;
  },
): Promise<void> {
  await appendTranscriptEvents(projectRoot, sessionId, ({ nextSeq }) => [{
    type: "session_metadata_updated",
    version: 1,
    sessionId,
    seq: nextSeq,
    timestamp: metadata.updatedAt,
    updatedAt: metadata.updatedAt,
    ...("bookId" in metadata ? { bookId: metadata.bookId } : {}),
    ...(metadata.sessionKind ? { sessionKind: metadata.sessionKind } : {}),
    ...(metadata.playMode ? { playMode: metadata.playMode } : {}),
    ...(metadata.creationStrategy ? { creationStrategy: metadata.creationStrategy } : {}),
    ...("title" in metadata ? { title: metadata.title } : {}),
  }]);
}

export async function persistBookSession(
  projectRoot: string,
  session: BookSession,
): Promise<void> {
  const events = await readTranscriptEvents(projectRoot, session.sessionId);
  if (events.length === 0) {
    await appendSessionCreatedEvent(projectRoot, session);
    /*
     * 新会话身上可能已经带着消息（调用方先 append 再 persist）。
     *
     * 只写 session_created 就把它们丢了——之前这条路由 legacy 迁移函数兜着，
     * 那个函数随文件存储一起删了。改成直接写成 message 事件：会话的真相是
     * 事件流，消息就该以事件的形式进去。
     */
    if (session.messages.length > 0) {
      await appendManualSessionMessages(
        projectRoot,
        session.sessionId,
        session.messages.map((m) => ({
          role: m.role === "assistant" ? "assistant" as const : m.role,
          content: m.content,
          timestamp: m.timestamp,
        })) as never,
        "",
      );
    }
    return;
  }

  await appendSessionMetadataUpdatedEvent(projectRoot, session.sessionId, {
    bookId: session.bookId,
    ...(session.sessionKind ? { sessionKind: session.sessionKind } : {}),
    ...(session.playMode ? { playMode: session.playMode } : {}),
    ...(session.creationStrategy ? { creationStrategy: session.creationStrategy } : {}),
    title: session.title,
    updatedAt: session.updatedAt,
  });
}

export interface BookSessionSummary {
  readonly sessionId: string;
  readonly bookId: string | null;
  readonly sessionKind?: SessionKind;
  readonly playMode?: PlayMode;
  readonly creationStrategy?: CreationStrategy;
  readonly title: string | null;
  readonly messageCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * 某本书下的会话列表。
 *
 * 原来是**扫 `.skoob/sessions` 目录**：一个会话一个文件，列表要 readdir 再
 * 逐个读回来。那条路已经删了——会话在库里（agent_session），按人隔离。
 */
export async function listBookSessions(
  projectRoot: string,
  bookId: string | null,
): Promise<ReadonlyArray<BookSessionSummary>> {
  const rows = await listAgentSessions(currentUserId());
  const sessionIds = rows.map((r) => r.id);

  const summaries = await Promise.all(
    [...sessionIds].map(async (sessionId): Promise<BookSessionSummary | null> => {
      try {
        const session = await loadBookSession(projectRoot, sessionId);
        if (!session || session.bookId !== bookId) return null;

        return {
          sessionId: session.sessionId,
          bookId: session.bookId,
          sessionKind: session.sessionKind,
          playMode: session.playMode,
          creationStrategy: session.creationStrategy,
          title: session.title,
          messageCount: session.messages.length,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        };
      } catch {
        return null;
      }
    }),
  );

  return summaries
    .filter((summary): summary is BookSessionSummary => summary !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function renameBookSession(
  projectRoot: string,
  sessionId: string,
  title: string,
): Promise<BookSession | null> {
  const session = await loadBookSession(projectRoot, sessionId);
  if (!session) return null;
  const updatedAt = Date.now();
  await appendSessionMetadataUpdatedEvent(projectRoot, sessionId, { title, updatedAt });
  return loadBookSession(projectRoot, sessionId);
}

export async function deleteBookSession(
  _projectRoot: string,
  sessionId: string,
): Promise<void> {
  // 事件带 ON DELETE CASCADE，一条 DELETE 走完。
  await deleteAgentSession(sessionId);
}

export async function migrateBookSession(
  projectRoot: string,
  sessionId: string,
  newBookId: string,
): Promise<BookSession | null> {
  const session = await loadBookSession(projectRoot, sessionId);
  if (!session) return null;
  if (session.bookId !== null) {
    throw new SessionAlreadyMigratedError(sessionId, session.bookId);
  }

  await appendSessionMetadataUpdatedEvent(projectRoot, sessionId, {
    bookId: newBookId,
    sessionKind: "book",
    updatedAt: Date.now(),
  });
  return loadBookSession(projectRoot, sessionId);
}

export async function createAndPersistBookSession(
  projectRoot: string,
  bookId: string | null,
  sessionId?: string,
  sessionKind?: SessionKind,
  options?: { readonly playMode?: PlayMode; readonly creationStrategy?: CreationStrategy },
): Promise<BookSession> {
  // 如果指定了 sessionId 且对应文件已存在，视为幂等操作直接返回（支持"用户发消息时才持久化 draft"流程）
  if (sessionId) {
    const existing = await loadBookSession(projectRoot, sessionId);
    if (existing) {
      if ((sessionKind && existing.sessionKind !== sessionKind) || (options?.playMode && existing.playMode !== options.playMode) || (options?.creationStrategy && existing.creationStrategy !== options.creationStrategy)) {
        await appendSessionMetadataUpdatedEvent(projectRoot, sessionId, {
          ...(sessionKind ? { sessionKind } : {}),
          ...(options?.playMode ? { playMode: options.playMode } : {}),
          ...(options?.creationStrategy ? { creationStrategy: options.creationStrategy } : {}),
          updatedAt: Date.now(),
        });
        return await loadBookSession(projectRoot, sessionId) ?? existing;
      }
      return existing;
    }
  }
  const session = createBookSession(bookId, sessionId, sessionKind, options);
  await appendSessionCreatedEvent(projectRoot, session);
  return session;
}
