/**
 * 聊天消息 —— 群聊/私聊的唯一存储。
 *
 * 替代两处旧存法：
 *   1. 仿真轮次写进 `.skoob/sessions/*.jsonl`，且**每一轮写进本书的每一个会话**
 *      （同一轮存几十份），前端要抓几十个文件才能拼出群聊；
 *   2. 用户自建群与导演发言写 `books/<id>/story/runtime/theater-groups.json`。
 *
 * 一条消息一行之后：左栏一次查询出全部群聊，未读 / @我的 / 分页才谈得上。
 *
 * 幂等：仿真消息带 `sourceRef`（`<execId>#<序号>`），回填脚本可以反复重跑。
 */
import { queryStrict, requirePool } from "./pool.js";
import { appendWorkbenchEvent } from "./workbench-events.js";

/* ── 类型 ── */

export type ChatSessionKind = "round" | "custom" | "direct";
export type ChatSenderKind = "agent" | "user" | "system";

export interface ChatSessionRecord {
  readonly id: number;
  readonly bookId: string;
  readonly uid: string;
  readonly kind: ChatSessionKind;
  readonly title: string;
  readonly stage: string;
  readonly chapter: number | null;
  readonly runId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChatMessageRecord {
  readonly id: number;
  readonly sessionId: number;
  readonly seq: number;
  readonly senderKind: ChatSenderKind;
  readonly senderRef: string;
  readonly senderName: string;
  readonly content: string;
  readonly action: string;
  readonly round: number | null;
  readonly meta: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

/** 左栏一条群聊要显示的全部东西 —— 一次查询拿齐。 */
export interface ChatSessionSummary extends ChatSessionRecord {
  readonly members: ReadonlyArray<{ readonly ref: string; readonly speeches: number }>;
  readonly messageCount: number;
  readonly roundCount?: number;
  readonly lastMessage: string | null;
  readonly lastSeq: number;
  readonly unread: number;
}

export interface EnsureSessionInput {
  readonly bookId: string;
  readonly uid: string;
  readonly kind: ChatSessionKind;
  readonly title: string;
  readonly stage?: string;
  readonly chapter?: number | null;
  readonly runId?: string;
}

export interface AppendMessageInput {
  readonly sessionId: number;
  readonly senderKind: ChatSenderKind;
  readonly senderName: string;
  readonly senderRef?: string;
  readonly content: string;
  readonly action?: string;
  readonly round?: number | null;
  readonly meta?: Readonly<Record<string, unknown>>;
  /** 回填幂等锚点（仿真消息用 `<execId>#<序号>`）。 */
  readonly sourceRef?: string | null;
}

/* ── 行 → 记录 ── */

const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : String(v));

interface SessionRow {
  id: string | number; book_id: string; uid: string; kind: ChatSessionKind;
  title: string; stage: string; chapter: number | null; run_id: string;
  created_at: Date | string; updated_at: Date | string;
  message_count?: number | string; round_count?: number; next_seq?: string | number; last_content?: string | null; last_sender?: string | null;
}

function toSession(r: SessionRow): ChatSessionRecord {
  return {
    id: Number(r.id), bookId: r.book_id, uid: r.uid, kind: r.kind, title: r.title,
    stage: r.stage, chapter: r.chapter, runId: r.run_id,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

interface MessageRow {
  id: string | number; session_id: string | number; seq: string | number;
  sender_kind: ChatSenderKind; sender_ref: string; sender_name: string;
  content: string; action: string; round: number | null;
  meta: Record<string, unknown>; created_at: Date | string;
}

function toMessage(r: MessageRow): ChatMessageRecord {
  return {
    id: Number(r.id), sessionId: Number(r.session_id), seq: Number(r.seq),
    senderKind: r.sender_kind, senderRef: r.sender_ref, senderName: r.sender_name,
    content: r.content, action: r.action, round: r.round,
    meta: r.meta ?? {}, createdAt: iso(r.created_at),
  };
}

/* ── 会话 ── */

/**
 * 取或建一个会话。
 *
 * 标题等字段**只在为空时补**，不覆盖：自动群的标题由前端按章节/步骤算好传进来，
 * 后来某次调用传了个空标题不该把它抹掉。
 */
export async function ensureChatSession(input: EnsureSessionInput): Promise<ChatSessionRecord> {
  const rows = await queryStrict<SessionRow>(
    `INSERT INTO chat_session (book_id, uid, kind, title, stage, chapter, run_id)
     VALUES ($1,$2,$3,$4,COALESCE($5,''),$6,COALESCE($7,''))
     ON CONFLICT (book_id, uid) DO UPDATE SET
       title      = COALESCE(NULLIF(EXCLUDED.title,''), chat_session.title),
       stage      = COALESCE(NULLIF(EXCLUDED.stage,''), chat_session.stage),
       chapter    = COALESCE(EXCLUDED.chapter, chat_session.chapter),
       run_id     = COALESCE(NULLIF(EXCLUDED.run_id,''), chat_session.run_id),
       updated_at = now()
     RETURNING id, book_id, uid, kind, title, stage, chapter, run_id, created_at, updated_at`,
    [
      input.bookId, input.uid, input.kind, input.title,
      input.stage ?? null, input.chapter ?? null, input.runId ?? null,
    ],
  );
  return toSession(rows[0]!);
}

export async function getChatSession(bookId: string, uid: string): Promise<ChatSessionRecord | null> {
  const rows = await queryStrict<SessionRow>(
    `SELECT id, book_id, uid, kind, title, stage, chapter, run_id, created_at, updated_at
       FROM chat_session WHERE book_id = $1 AND uid = $2`,
    [bookId, uid],
  );
  return rows[0] ? toSession(rows[0]) : null;
}

export async function deleteChatSession(bookId: string, uid: string): Promise<boolean> {
  // 全库禁用外键（049）：消息/参与者/已读按 session id 显式删，不再依赖级联。
  const sessions = await queryStrict<{ id: string }>(
    "SELECT id FROM chat_session WHERE book_id = $1 AND uid = $2",
    [bookId, uid],
  );
  if (sessions.length === 0) return false;
  const ids = sessions.map((row) => row.id);
  await queryStrict(
    "DELETE FROM chat_message WHERE session_id = ANY($1::bigint[])",
    [ids],
  );
  await queryStrict(
    "DELETE FROM chat_participant WHERE session_id = ANY($1::bigint[])",
    [ids],
  );
  await queryStrict(
    "DELETE FROM chat_read_state WHERE session_id = ANY($1::bigint[])",
    [ids],
  );
  await queryStrict(
    "DELETE FROM chat_session WHERE id = ANY($1::bigint[])",
    [ids],
  );
  return true;
}

/* ── 消息 ── */

/**
 * 追加一条消息。
 *
 * `seq` 从 `chat_session.next_seq` 发号（`UPDATE ... RETURNING` 拿行锁，天然串行），
 * 不用 `MAX(seq)+1` —— 那个在并发写下会撞。
 *
 * 带 `sourceRef` 且已存在时返回既有那条（回填可反复重跑）。
 */
export async function appendChatMessage(input: AppendMessageInput): Promise<ChatMessageRecord> {
  return (await appendChatMessages([input]))[0]!;
}

/** A complete round can commit messages atomically, with stable replay keys. */
export async function appendChatMessages(inputs: ReadonlyArray<AppendMessageInput>): Promise<ChatMessageRecord[]> {
  if (inputs.length === 0) return [];
  const client = await requirePool().connect();
  const query = async <T>(sql: string, params: unknown[]): Promise<T[]> => (await client.query(sql, params)).rows as T[];
  try {
    await client.query("BEGIN");
    const ids = [...new Set(inputs.map((input) => input.sessionId))].sort((a, b) => a - b);
    const locked = await client.query("SELECT id, book_id, uid FROM chat_session WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE", [ids]);
    if (locked.rows.length !== ids.length) throw new Error("会话不存在");
    const append = async (input: AppendMessageInput): Promise<ChatMessageRecord> => {

  if (input.sourceRef) {
    const existing = await query<MessageRow>(
      `SELECT id, session_id, seq, sender_kind, sender_ref, sender_name, content, action,
              round, meta, created_at
         FROM chat_message WHERE source_ref = $1`,
      [input.sourceRef],
    );
    if (existing[0]) return toMessage(existing[0]);
  }

  const seqRows = await query<{ seq: string | number }>(
    `UPDATE chat_session SET next_seq = next_seq + 1, updated_at = now(),
      message_count=message_count+1,last_content=$2,last_sender=$3,
      round_count=round_count+CASE WHEN $4::integer IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM chat_message WHERE session_id=$1 AND round=$4) THEN 1 ELSE 0 END
      WHERE id = $1 RETURNING next_seq - 1 AS seq`,
    [input.sessionId,input.content,input.senderName,input.round ?? null],
  );
  if (!seqRows[0]) throw new Error(`会话不存在：${input.sessionId}`);
  const seq = Number(seqRows[0].seq);

  const rows = await query<MessageRow>(
    `INSERT INTO chat_message
       (session_id, seq, sender_kind, sender_ref, sender_name, content, action, round, meta, source_ref)
     VALUES ($1,$2,$3,COALESCE($4,''),$5,$6,COALESCE($7,''),$8,COALESCE($9::jsonb,'{}'::jsonb),$10)
     RETURNING id, session_id, seq, sender_kind, sender_ref, sender_name, content, action,
               round, meta, created_at`,
    [
      input.sessionId, seq, input.senderKind, input.senderRef ?? null, input.senderName,
      input.content, input.action ?? null, input.round ?? null,
      input.meta ? JSON.stringify(input.meta) : null, input.sourceRef ?? null,
    ],
  );

  // 发言数：只有智能体发言算「在场」。导演与系统提示不进成员列表。
  if (input.senderKind === "agent") {
    await query(
      `INSERT INTO chat_participant (session_id, agent_ref, speeches) VALUES ($1,$2,1)
       ON CONFLICT (session_id, agent_ref) DO UPDATE SET speeches = chat_participant.speeches + 1`,
      [input.sessionId, input.senderRef || input.senderName],
    );
  }
  return toMessage(rows[0]!);
    };
    const records: ChatMessageRecord[] = [];
    for (const input of inputs) records.push(await append(input));
    for (const session of locked.rows) {
      await appendWorkbenchEvent(client, session.book_id, "chat:round", { bookId: session.book_id, sessionUid: session.uid });
    }
    await client.query("COMMIT");
    return records;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

/** 这个群已经生成过的分享 token（一个群一个，重复点「分享」复用）。 */
export async function getChatShareToken(sessionId: number): Promise<string | null> {
  const rows = await queryStrict<{ share_token: string | null }>(
    `SELECT share_token FROM chat_session WHERE id = $1`, [sessionId],
  );
  return rows[0]?.share_token ?? null;
}

export async function setChatShareToken(sessionId: number, token: string): Promise<void> {
  await queryStrict(`UPDATE chat_session SET share_token = $2 WHERE id = $1`, [sessionId, token]);
}

/** 确保成员在场（还没发过言的角色也要出现在群里，比如刚拉进来的）。 */
export async function addChatParticipants(
  sessionId: number,
  refs: ReadonlyArray<string>,
): Promise<void> {
  for (const ref of refs) {
    if (!ref.trim()) continue;
    await queryStrict(
      `INSERT INTO chat_participant (session_id, agent_ref, speeches) VALUES ($1,$2,0)
       ON CONFLICT (session_id, agent_ref) DO NOTHING`,
      [sessionId, ref],
    );
  }
}

export async function listChatMessages(
  sessionId: number,
  options?: { readonly limit?: number; readonly afterSeq?: number },
): Promise<ReadonlyArray<ChatMessageRecord>> {
  const limit = Math.min(Math.max(options?.limit ?? 500, 1), 2000);
  const rows = await queryStrict<MessageRow>(
    `SELECT id, session_id, seq, sender_kind, sender_ref, sender_name, content, action,
            round, meta, created_at
       FROM chat_message
      WHERE session_id = $1 AND seq > COALESCE($2, 0)
      ORDER BY seq ASC
      LIMIT ${limit}`,
    [sessionId, options?.afterSeq ?? null],
  );
  return rows.map(toMessage);
}

/* ── 左栏：会话列表 + 成员 + 最后一句 + 未读 ── */

interface SummaryRow extends SessionRow {
  message_count: string | number;
  last_message: string | null;
  last_sender: string | null;
  last_seq: string | number | null;
  unread: string | number;
  members: Array<{ ref: string; speeches: number }> | null;
}

/** The stage's simulation feed uses session coordinates and message cursors. */
export async function listBookRoundSessions(bookId: string, stage: string) {
  const rows = await queryStrict<Pick<SessionRow, "uid" | "stage" | "chapter" | "run_id" | "created_at" | "next_seq">>(
    `SELECT uid, stage, chapter, run_id, created_at, next_seq FROM chat_session
     WHERE book_id=$1 AND kind='round' AND stage=$2 ORDER BY created_at`, [bookId, stage],
  );
  return rows.map(row => ({ kind: "round" as const, uid: row.uid, stage: row.stage, chapter: row.chapter,
    runId: row.run_id, createdAt: iso(row.created_at), lastSeq: Number(row.next_seq ?? 1) - 1 }));
}

/**
 * 一本书的全部群聊 + 成员 + 最后一句 + 未读。
 *
 * 全库禁 JOIN（用户裁决 2026-09-09）：拆成 4 条**单表**查询，按 ID 在内存拼装——
 * 每张表一次往返，行为与原来的 LATERAL 版本一致。
 */
export async function listBookChat(
  bookId: string,
  userId?: string,
): Promise<ReadonlyArray<ChatSessionSummary>> {
  const sessions = await queryStrict<SessionRow>(
    `SELECT id, book_id, uid, kind, title, stage, chapter, run_id, created_at, updated_at, message_count,round_count,next_seq,last_content,last_sender
       FROM chat_session WHERE book_id = $1
      ORDER BY updated_at DESC`,
    [bookId],
  );
  if (sessions.length === 0) return [];
  const ids = sessions.map((session) => session.id);

  const msgBySession = new Map(sessions.map((row) => [String(row.id), {
    cnt: row.message_count ?? 0, max_seq: Number(row.next_seq ?? 1)-1,
    last_content: row.last_content, last_sender: row.last_sender,
  }]));

  const readRows = userId
    ? await queryStrict<{ session_id: string; last_read_seq: string | number }>(
      `SELECT session_id, last_read_seq FROM chat_read_state
        WHERE user_id = $1 AND session_id = ANY($2::bigint[])`,
      [userId, ids],
    )
    : [];
  const readBySession = new Map(readRows.map((row) => [String(row.session_id), Number(row.last_read_seq)]));

  const participantRows = await queryStrict<{ session_id: string; ref: string; speeches: string | number }>(
    `SELECT session_id, agent_ref AS ref, speeches FROM chat_participant
      WHERE session_id = ANY($1::bigint[])
      ORDER BY speeches DESC, agent_ref`,
    [ids],
  );
  const membersBySession = new Map<string, Array<{ ref: string; speeches: number }>>();
  for (const row of participantRows) {
    const key = String(row.session_id);
    const list = membersBySession.get(key) ?? [];
    list.push({ ref: row.ref, speeches: Number(row.speeches) });
    membersBySession.set(key, list);
  }

  return sessions.map((session) => {
    const sid = String(session.id);
    const msg = msgBySession.get(sid);
    const lastSeq = Number(msg?.max_seq ?? 0);
    const lastRead = readBySession.get(sid) ?? 0;
    const members = membersBySession.get(sid) ?? [];
    return {
      ...toSession(session),
      members,
      messageCount: Number(msg?.cnt ?? 0),
      roundCount: session.round_count ?? 0,
      lastMessage: msg?.last_content !== null && msg?.last_content !== undefined && msg.last_sender
        ? `${msg.last_sender}：${msg.last_content}`
        : null,
      lastSeq,
      unread: Math.max(lastSeq - lastRead, 0),
    };
  });
}

/* ── 未读 ── */

export async function markChatRead(sessionId: number, userId: string, seq: number): Promise<void> {
  await queryStrict(
    `INSERT INTO chat_read_state (session_id, user_id, last_read_seq) VALUES ($1,$2,$3)
     ON CONFLICT (session_id, user_id) DO UPDATE SET
       -- 只前进不后退：翻回历史消息不该把未读数又变出来
       last_read_seq = GREATEST(chat_read_state.last_read_seq, EXCLUDED.last_read_seq),
       updated_at = now()`,
    [sessionId, userId, seq],
  );
}
