-- 热榜：封榜快照 + 关键词订阅榜 + 平台订阅开关。
--
-- 从 .skoob/tianmo-hotboard.db（SQLite）迁来。这三张表都是业务事实：
-- 「某平台某时刻榜上是什么」「作者订阅了哪些关键词」「哪些平台开着」——
-- 采集管线、热榜页、灵感直通全都以它们为准，不是某次抓取的中间态。
CREATE TABLE IF NOT EXISTS hotboard_snapshot (
  id          BIGSERIAL PRIMARY KEY,
  board_id    TEXT NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL,
  status      TEXT NOT NULL,
  -- 榜单条目整体存 JSONB：形状由 HotboardItem 说了算，拆表等于把类型抄第二遍
  items       JSONB NOT NULL DEFAULT '[]'::jsonb
);
-- 两个热查询：每平台最近一次（latestSnapshots）、按平台倒序回看（rankHistory）
CREATE INDEX IF NOT EXISTS hotboard_snapshot_board_idx
  ON hotboard_snapshot (board_id, id DESC);

CREATE TABLE IF NOT EXISTS hotboard_keyword_board (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  keywords   JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hotboard_keyword_board_created_idx
  ON hotboard_keyword_board (created_at DESC);

-- 只存**显式改过**的平台：没有记录 = 默认启用（开箱即全量展示/采集）。
CREATE TABLE IF NOT EXISTS hotboard_board_subscription (
  board_id   TEXT PRIMARY KEY,
  enabled    BOOLEAN NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
