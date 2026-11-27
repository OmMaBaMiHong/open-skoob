-- 恢复 tianmo_hot_item 表（044 曾误删）：
-- 脑洞频道的 persistHotItems 仍需条目级存储来支撑聚合/搜索读侧。
CREATE TABLE IF NOT EXISTS tianmo_hot_item (
  id            TEXT PRIMARY KEY,
  topic_id      TEXT NOT NULL,
  board_id      TEXT NOT NULL DEFAULT '',
  platform      TEXT NOT NULL DEFAULT '',
  title         TEXT NOT NULL,
  url           TEXT NOT NULL DEFAULT '',
  rank          INTEGER,
  payload       JSONB,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tianmo_item_topic ON tianmo_hot_item (topic_id);
CREATE INDEX IF NOT EXISTS idx_tianmo_item_board ON tianmo_hot_item (board_id, rank);
