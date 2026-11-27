-- 叙事记忆进库：时间性事实 / 章摘要 / 伏笔。
--
-- 原来 node:sqlite 直开 `<bookDir>/story/memory.db` 真文件（外加 -wal/-shm）。
-- 写书侧它是「可重建的加速索引」（权威在经门面的 markdown/JSON），但互动影游
-- 侧往里写角色动机与声线，**没有任何重建路径**——换台机器数据就没了。
-- 平台上数据逻辑归 PG：三张表合一处，按 (domain, domain_id) 分域：
--   book / <bookId>       —— 写书侧（可重建，重建脚本直接覆盖写）
--   film / <projectId>    —— 互动影游侧（业务数据）
CREATE TABLE IF NOT EXISTS memory_fact (
  id                  BIGSERIAL PRIMARY KEY,
  domain              TEXT NOT NULL,
  domain_id           TEXT NOT NULL,
  subject             TEXT NOT NULL,
  predicate           TEXT NOT NULL,
  object              TEXT NOT NULL,
  valid_from_chapter  INTEGER NOT NULL,
  valid_until_chapter INTEGER,
  source_chapter      INTEGER NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_memory_fact_subject
  ON memory_fact (domain, domain_id, subject);
-- 「当前有效」是最热的查询（valid_until IS NULL）。
CREATE INDEX IF NOT EXISTS idx_memory_fact_open
  ON memory_fact (domain, domain_id) WHERE valid_until_chapter IS NULL;

CREATE TABLE IF NOT EXISTS memory_summary (
  domain        TEXT NOT NULL,
  domain_id     TEXT NOT NULL,
  chapter       INTEGER NOT NULL,
  title         TEXT NOT NULL,
  characters    TEXT NOT NULL DEFAULT '',
  events        TEXT NOT NULL DEFAULT '',
  state_changes TEXT NOT NULL DEFAULT '',
  hook_activity TEXT NOT NULL DEFAULT '',
  mood          TEXT NOT NULL DEFAULT '',
  chapter_type  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (domain, domain_id, chapter)
);

CREATE TABLE IF NOT EXISTS memory_hook (
  domain                TEXT NOT NULL,
  domain_id             TEXT NOT NULL,
  hook_id               TEXT NOT NULL,
  start_chapter         INTEGER NOT NULL DEFAULT 0,
  type                  TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'open',
  last_advanced_chapter INTEGER NOT NULL DEFAULT 0,
  expected_payoff       TEXT NOT NULL DEFAULT '',
  payoff_timing         TEXT NOT NULL DEFAULT '',
  notes                 TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (domain, domain_id, hook_id)
);
