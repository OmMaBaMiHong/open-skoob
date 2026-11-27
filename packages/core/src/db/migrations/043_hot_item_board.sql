-- 热点条目补来源榜单 id：读侧（首页榜单/聚合/搜索）从 PG 直出的定位键。
ALTER TABLE tianmo_hot_item ADD COLUMN IF NOT EXISTS board_id TEXT;
-- 原始条目全字段（heat/heatLabel/summary 等平台差异字段），读侧原样还原。
ALTER TABLE tianmo_hot_item ADD COLUMN IF NOT EXISTS payload JSONB;
CREATE INDEX IF NOT EXISTS idx_tianmo_item_board
  ON tianmo_hot_item (board_id, rank);
