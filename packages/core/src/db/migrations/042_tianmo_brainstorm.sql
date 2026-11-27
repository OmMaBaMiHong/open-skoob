-- 天魔脑洞：热点 → 聚合同题 → AI 脑洞卡 → 引用创作 的完整闭环。
-- 采集/聚合在后台任务里落库，前端永远只读现成数据；
-- AI 卡每日预生成（运营可置顶），按表现淘汰（LRU/LFU 混合策略），
-- expired 只标记不物理删除——保留分析底料。

-- 聚合同题：跨平台"多平台同时在说"的合并结果（采集时合并落库）。
CREATE TABLE IF NOT EXISTS tianmo_topic (
  id              TEXT PRIMARY KEY,          -- 标题归一化哈希
  title           TEXT NOT NULL,
  platforms       TEXT[] NOT NULL DEFAULT '{}',
  platform_count  INTEGER NOT NULL DEFAULT 1,
  best_rank       INTEGER,
  heat_score      INTEGER NOT NULL DEFAULT 0,
  sample_url      TEXT,
  first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tianmo_topic_heat
  ON tianmo_topic (last_seen_at DESC, heat_score DESC);

-- 热点条目：单平台单条（归属于某个聚合同题）。
CREATE TABLE IF NOT EXISTS tianmo_hot_item (
  id            TEXT PRIMARY KEY,            -- platform + 标题哈希
  topic_id      TEXT NOT NULL REFERENCES tianmo_topic(id) ON DELETE CASCADE,
  platform      TEXT NOT NULL,
  title         TEXT NOT NULL,
  url           TEXT NOT NULL,
  rank          INTEGER,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tianmo_item_topic
  ON tianmo_hot_item (topic_id);

-- AI 脑洞卡：每日预生成的"热点 → 故事切入点"模板。
CREATE TABLE IF NOT EXISTS tianmo_brainstorm_card (
  id            TEXT PRIMARY KEY,
  topic_id      TEXT NOT NULL REFERENCES tianmo_topic(id),
  batch_date    DATE NOT NULL,
  original_title TEXT NOT NULL,
  original_url  TEXT,
  title         TEXT NOT NULL,               -- 脑洞标题（故事切入点）
  genre         TEXT NOT NULL,
  core_conflict TEXT NOT NULL,
  protagonist   TEXT NOT NULL,
  premise       TEXT NOT NULL,
  full_plan     JSONB NOT NULL,              -- 完整 AI 方案（含实体虚构化建议）
  pinned        BOOLEAN NOT NULL DEFAULT false,
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','expired','proven')),
  expire_reason TEXT,
  impression_count INTEGER NOT NULL DEFAULT 0,
  click_count      INTEGER NOT NULL DEFAULT 0,
  used_count       INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_brainstorm_card_list
  ON tianmo_brainstorm_card (pinned DESC, created_at DESC) WHERE status <> 'expired';
CREATE INDEX IF NOT EXISTS idx_brainstorm_card_batch
  ON tianmo_brainstorm_card (batch_date);

-- 埋点事件：曝光(impression) / 感兴趣(click) / 引用(use) / 成书(create)。
CREATE TABLE IF NOT EXISTS tianmo_card_event (
  id         BIGSERIAL PRIMARY KEY,
  card_id    TEXT NOT NULL REFERENCES tianmo_brainstorm_card(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('impression','click','use','create')),
  visitor_id TEXT,
  user_id    TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_card_event_card
  ON tianmo_card_event (card_id, event_type, created_at);

-- 书 ↔ 来源热点：创作库里每本书都能溯源"灵感来自哪条热点"。
CREATE TABLE IF NOT EXISTS book_source_topic (
  book_id        TEXT PRIMARY KEY,
  card_id        TEXT NOT NULL,
  topic_id       TEXT,
  original_url   TEXT,
  original_title TEXT,
  user_id        TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
