-- 天魔转化漏斗事件（用户裁决 2026-09-09：查看/使用/二创/搜索行为全量入库可统计）。
-- 单表、无外键；卡片的曝光/点击仍走 tianmo_card_event，本表承接其余行为。
CREATE TABLE IF NOT EXISTS tianmo_funnel_event (
  id            BIGSERIAL PRIMARY KEY,
  event_type    TEXT NOT NULL,            -- item_view / item_click / item_use / search / rewrite
  subject_type  TEXT NOT NULL DEFAULT '', -- hot_item / search / plan
  subject_id    TEXT NOT NULL DEFAULT '',
  subject_title TEXT NOT NULL DEFAULT '',
  query         TEXT NOT NULL DEFAULT '',
  visitor_id    TEXT,
  user_id       TEXT,
  meta          JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tianmo_funnel_event_idx ON tianmo_funnel_event (event_type, created_at);
