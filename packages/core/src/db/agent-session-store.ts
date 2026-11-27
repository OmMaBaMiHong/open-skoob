/**
 * 智能体会话记录（transcript）—— 库里那份。
 *
 * ── 为什么必须进库 ──
 *
 * 原来是 `.skoob/sessions/<id>.jsonl`，一个会话一个文件。它**不是缓存**：
 * agent-session 靠这些事件恢复上下文，没有它对话就断了记忆。放在磁盘上的
 * 后果是三条都踩：换台机器聊天记录全没有；所有用户的会话堆在同一个目录里，
 * 谁都能读；删一个文件就永久丢一段对话，没有任何记录。
 *
 * ── 形状照搬事件流 ──
 *
 * 事件体整份存 jsonb，只把查询要用的 seq/type 提成列。事件类型是会长的
 * （新增一种是常事），拆成列的话每加一种都要改表。
 *
 * 接口刻意与文件版**逐个对应**（readTranscriptEvents / nextTranscriptSeq /
 * appendTranscriptEvents），调用方换个 import 就行，不用改逻辑。
 */
import { query, queryStrict } from "./pool.js";
import { currentUserId } from "../llm/credential-port.js";

/** 事件的最小形状。完整校验在 core/interaction 那层的 zod schema。 */
export interface StoredTranscriptEvent {
  readonly sessionId: string;
  readonly seq: number;
  readonly type: string;
  readonly [key: string]: unknown;
}

/** 会话的元信息。从事件里提出来，供列表页按人过滤。 */
export interface AgentSessionRow {
  readonly id: string;
  readonly ownerUserId: string | null;
  readonly bookId: string | null;
  readonly sessionKind: string;
  readonly title: string;
  readonly updatedAt: string;
}

/** 确保会话行存在。事件先到、元信息后到是常态，所以这里只补不覆盖。 */
export async function ensureAgentSession(input: {
  readonly id: string;
  readonly ownerUserId?: string | null;
  readonly bookId?: string | null;
  readonly sessionKind?: string;
  readonly title?: string;
}): Promise<void> {
  await queryStrict(
    `INSERT INTO agent_session (slug, owner_user_id, book_id, session_kind, title)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (slug) DO UPDATE SET
       -- 归属只在第一次写入时定：后来者不能把会话「拿走」。
       owner_user_id = COALESCE(agent_session.owner_user_id, EXCLUDED.owner_user_id),
       book_id       = COALESCE(EXCLUDED.book_id, agent_session.book_id),
       session_kind  = CASE WHEN EXCLUDED.session_kind <> '' THEN EXCLUDED.session_kind
                            ELSE agent_session.session_kind END,
       title         = CASE WHEN EXCLUDED.title <> '' THEN EXCLUDED.title
                            ELSE agent_session.title END,
       updated_at    = now()`,
    [
      input.id, input.ownerUserId ?? null, input.bookId ?? null,
      input.sessionKind ?? "", input.title ?? "",
    ],
  );
}

/** 一个会话的全部事件，按 seq 升序。 */
export async function readAgentSessionEvents(sessionId: string): Promise<StoredTranscriptEvent[]> {
  const rows = await query<{ payload: StoredTranscriptEvent }>(
    `SELECT payload FROM agent_session_event WHERE session_id = $1 ORDER BY seq`,
    [sessionId],
  );
  return rows.map((r) => r.payload);
}

/**
 * 追加路径的游标：下一个 seq + 会话是否已有 session_created。两个子查询都走索引
 * （主键 (session_id, seq) 取 max、(session_id, type, seq) 判存在），与会话长度无关——
 * 此前每追加一条事件都要把全会话的 seq/type 拉回来，仍是每次 O(n)。
 */
export async function agentSessionAppendCursor(
  sessionId: string,
): Promise<{ readonly nextSeq: number; readonly hasSessionCreated: boolean }> {
  const rows = await query<{ max: string | null; has_created: boolean }>(
    `SELECT (SELECT max(seq) FROM agent_session_event WHERE session_id = $1)::text AS max,
            EXISTS (SELECT 1 FROM agent_session_event WHERE session_id = $1 AND type = 'session_created') AS has_created`,
    [sessionId],
  );
  return { nextSeq: Number(rows[0]?.max ?? 0) + 1, hasSessionCreated: rows[0]?.has_created === true };
}

/** 某类型事件的最大 seq（无则 0）。committed seq 归因等场景的轻量读。 */
export async function maxAgentSessionEventSeq(sessionId: string, type: string): Promise<number> {
  const rows = await query<{ max: string | null }>(
    `SELECT max(seq)::text AS max FROM agent_session_event WHERE session_id = $1 AND type = $2`,
    [sessionId, type],
  );
  return Number(rows[0]?.max ?? 0);
}

/** 下一个可用的 seq。空会话从 1 开始。 */
export async function nextAgentSessionSeq(sessionId: string): Promise<number> {
  const rows = await query<{ max: string | null }>(
    `SELECT max(seq)::text AS max FROM agent_session_event WHERE session_id = $1`,
    [sessionId],
  );
  return Number(rows[0]?.max ?? 0) + 1;
}

/**
 * 追加事件。
 *
 * `ON CONFLICT DO NOTHING`：同一个 (session, seq) 只会有一行。重放、迁移脚本
 * 重跑、并发写撞上同一个 seq —— 都不会写出重复的第 3 条。
 *
 * 归属在这里落：ensureAgentSession 只补不覆盖，所以**第一个写事件的人就是
 * 主人**。当初写入从不带 owner，每一行 owner_user_id 都是 NULL，读侧的
 * 「无主放行」把隔离整个架空——迁移 034 说的「会话按人隔离」直到补上这一行
 * 才真正生效。
 */
export async function appendAgentSessionEvents(
  sessionId: string,
  events: ReadonlyArray<StoredTranscriptEvent>,
): Promise<void> {
  if (events.length === 0) return;
  await ensureAgentSession({ id: sessionId, ...sessionMetaFromEvents(events) });
  for (const e of events) {
    await queryStrict(
      `INSERT INTO agent_session_event (session_id, seq, type, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (session_id, seq) DO NOTHING`,
      [sessionId, e.seq, e.type, JSON.stringify(e)],
    );
  }
  await queryStrict(`UPDATE agent_session SET updated_at = now() WHERE slug = $1`, [sessionId]);
}

/**
 * 这个人的会话列表。
 *
 * 无主会话（历史数据，迁移前建的）对**所有人**可见——它们没有归属可言，
 * 拦下来等于让存量用户打不开自己的对话。新建的一律带 owner。
 */
export async function listAgentSessions(userId: string | null): Promise<ReadonlyArray<AgentSessionRow>> {
  const rows = await query<{
    id: string; owner_user_id: string | null; book_id: string | null;
    session_kind: string; title: string; updated_at: string;
  }>(
    `SELECT slug AS id, owner_user_id, book_id, session_kind, title,
            to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS updated_at
       FROM agent_session
      WHERE owner_user_id IS NULL OR owner_user_id = $1
      ORDER BY updated_at DESC`,
    [userId],
  );
  return rows.map((r) => ({
    id: r.id, ownerUserId: r.owner_user_id, bookId: r.book_id,
    sessionKind: r.session_kind, title: r.title, updatedAt: r.updated_at,
  }));
}

/** 这个人能不能读这个会话。无主的放行，理由同上。 */
export async function canReadAgentSession(sessionId: string, userId: string | null): Promise<boolean> {
  const rows = await query<{ owner_user_id: string | null }>(
    `SELECT owner_user_id FROM agent_session WHERE slug = $1`, [sessionId],
  );
  if (rows.length === 0) return true;   // 库里没有 = 还没迁过来的老会话
  const owner = rows[0]!.owner_user_id;
  return owner === null || owner === userId;
}

export async function deleteAgentSession(sessionId: string): Promise<void> {
  // 全库禁用外键（049）：事件按 session id 显式删，不再依赖级联。
  await queryStrict(`DELETE FROM agent_session_event WHERE session_id = $1`, [sessionId]);
  await queryStrict(`DELETE FROM agent_session WHERE slug = $1`, [sessionId]);
}

/**
 * 从这批事件里抠会话元数据（主人、书、种类、标题）。
 *
 * 事件体里带什么就取什么：session_created / session_metadata_updated 有
 * bookId / sessionKind / title，其余事件只有 sessionId。都取「第一个非空」，
 * 剩下的交给 ensureAgentSession 的「只补不覆盖」。
 */
function sessionMetaFromEvents(events: ReadonlyArray<StoredTranscriptEvent>): {
  readonly ownerUserId: string | null;
  readonly bookId: string | null;
  readonly sessionKind: string;
  readonly title: string;
} {
  let bookId: string | null = null;
  let sessionKind = "";
  let title = "";
  for (const e of events) {
    if (bookId === null && typeof e.bookId === "string" && e.bookId) bookId = e.bookId;
    if (!sessionKind && typeof e.sessionKind === "string") sessionKind = e.sessionKind;
    if (!title && typeof e.title === "string") title = e.title;
  }
  return { ownerUserId: currentUserId(), bookId, sessionKind, title };
}
