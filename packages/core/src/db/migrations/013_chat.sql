-- 聊天消息（Phase 2）
--
-- 为什么从 jsonl 挪进来：
--   后端 pushSimulationRound 把每一轮写进本书的**每一个**会话（一本跑久了的书
--   有几十个会话），同一轮因此存了几十份；前端要抓几十个文件才能拼出群聊
--   （实测首屏 5~7 秒）。一条消息一行之后，复制没了，
--   未读 / @我的 / 分页 / 按群查也才成立。
--
-- 不迁的东西见计划 §4.3：六师对话的 transcript（.skoob/sessions/*.jsonl）留在文件里，
-- 它绑定 pi-agent-core 的 AgentMessage 与工具执行记录，是 agent 循环的运行时格式，
-- 不是「聊天消息」。

CREATE TABLE IF NOT EXISTS chat_session (
  id          BIGSERIAL PRIMARY KEY,
  book_id     TEXT NOT NULL,
  -- 业务标识：round:<runId>（仿真自动建的群）| user:<ts>（用户拉的群/私聊）
  uid         TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('round','custom','direct')),
  title       TEXT NOT NULL,
  -- 服务于哪一步（worldview / outline / chapter_plan / chapter_write）
  stage       TEXT NOT NULL DEFAULT '',
  chapter     INTEGER,
  -- 自动群：对应哪一场 runSimulation（同一步骤重铸过会有多场）
  run_id      TEXT NOT NULL DEFAULT '',
  -- 会话内消息序号的发号器。用它而不是 MAX(seq)+1：后者在并发写下会撞，
  -- UPDATE ... RETURNING 拿的是行锁，天然串行。
  next_seq    BIGINT NOT NULL DEFAULT 1,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, uid)
);

CREATE INDEX IF NOT EXISTS chat_session_book_idx ON chat_session(book_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_message (
  id          BIGSERIAL PRIMARY KEY,
  session_id  BIGINT NOT NULL REFERENCES chat_session(id) ON DELETE CASCADE,
  -- 会话内单调递增。前端按它排序与增量拉取，也是未读数的锚点。
  seq         BIGINT NOT NULL,
  sender_kind TEXT NOT NULL CHECK (sender_kind IN ('agent','user','system')),
  -- agent.uid | 用户 id | 'system'
  sender_ref  TEXT NOT NULL DEFAULT '',
  -- 冗余一份显示名：角色改名之后，历史消息仍应显示他当时的名字
  sender_name TEXT NOT NULL,
  content     TEXT NOT NULL,
  -- wonderwall 动作类型（create_post / create_comment…），非仿真消息为空
  action      TEXT NOT NULL DEFAULT '',
  round       INTEGER,
  -- mentions / userMode / emotion 之类的附加信息，形状会演进，不进列
  meta        JSONB NOT NULL DEFAULT '{}',
  /*
   * 来源锚点 —— 回填幂等的依据。
   *
   * 仿真消息来自 tianyan_dialogue 工具卡，形如 `<execId>#<第几条>`。
   * 有了它，扫 jsonl 的回填脚本可以反复重跑：同一条消息只会有一行。
   * 用户发的消息没有来源锚点，所以可空（唯一索引也只对非空生效）。
   */
  source_ref  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (session_id, seq)
);

CREATE INDEX IF NOT EXISTS chat_message_session_idx ON chat_message(session_id, seq DESC);
CREATE UNIQUE INDEX IF NOT EXISTS chat_message_source_idx
  ON chat_message(source_ref) WHERE source_ref IS NOT NULL;

-- 在场成员。发言数冗余在这里，是为了让「左栏一次查询就能出群聊 + 成员」——
-- 每次现算 GROUP BY 在消息多了以后会明显变慢。
CREATE TABLE IF NOT EXISTS chat_participant (
  session_id  BIGINT NOT NULL REFERENCES chat_session(id) ON DELETE CASCADE,
  -- 智能体名（仿真流里名字就是标识）；能对上 agent 表时也可以是 agent.uid
  agent_ref   TEXT NOT NULL,
  speeches    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, agent_ref)
);

-- 未读：记到哪条 seq 为止读过了。多端一致等多用户阶段再说。
CREATE TABLE IF NOT EXISTS chat_read_state (
  session_id    BIGINT NOT NULL REFERENCES chat_session(id) ON DELETE CASCADE,
  user_id       TEXT   NOT NULL,
  last_read_seq BIGINT NOT NULL DEFAULT 0,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, user_id)
);
