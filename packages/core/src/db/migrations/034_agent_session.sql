-- 智能体会话记录（transcript）进库。
--
-- ── 原来是什么样 ──
--
-- `.skoob/sessions/<id>.jsonl`，一个会话一个文件，追加写。它**不是缓存**：
-- agent-session.ts 靠 readTranscriptEvents 恢复上下文，没有它对话就断了记忆。
--
-- 于是：换台机器聊天记录全没有；所有用户的会话混在同一个目录里，谁都能读；
-- 删一个文件就永久丢一段对话，没有任何记录。
--
-- ── 为什么不复用 chat_message ──
--
-- 那张表是**剧场对话**的（sender_kind=agent/user、round、action、agent uid），
-- 描述的是「哪个角色在第几轮说了什么」。transcript 描述的是「这次请求里
-- 模型收到什么、吐了什么、调了哪个工具」——version/seq/type 的事件流。
-- 硬塞进一张表要么加一堆互斥的空列，要么把两边的语义都磨平。
--
-- ── 形状照搬事件流 ──
--
-- 事件体整份存 jsonb：它的形状会随功能演进（新增事件类型是常事），
-- 拆成列的话每加一种事件就要改表。只把**查询要用的**几个字段提出来。

CREATE TABLE IF NOT EXISTS agent_session (
  -- 与文件名同一个 id，迁移后仍能对上。
  id          TEXT PRIMARY KEY,
  -- sub2api 用户 id。跨库不建外键，与 asset.creator_user_id 同一口径。
  -- 会话必须按人隔离——这是把它从共享目录搬进来的首要理由。
  owner_user_id TEXT,
  book_id     TEXT,
  session_kind TEXT NOT NULL DEFAULT '',
  title       TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_session_owner_idx
  ON agent_session (owner_user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS agent_session_book_idx
  ON agent_session (book_id) WHERE book_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS agent_session_event (
  session_id TEXT NOT NULL REFERENCES agent_session(id) ON DELETE CASCADE,
  -- 会话内单调递增，与文件里那份 seq 一致。
  seq        BIGINT NOT NULL,
  -- session_created / request_started / message / tool_result / …
  type       TEXT NOT NULL,
  -- 事件本体。形状随功能演进，不拆列。
  payload    JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 同一个 seq 只能有一条：追加写重放/迁移脚本重跑都不会写重。
  PRIMARY KEY (session_id, seq)
);
