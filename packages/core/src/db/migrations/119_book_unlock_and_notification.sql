-- 付费解锁（知识图谱 / 母本使用）与站内通知（v1）。
--
-- 书分两界（老板 2026-10-01 定案）：公开书人人直接看（含匿名），无权限限制；
-- 私密书达到资格底线才可付费解锁。解锁一次 = 获得该资产的使用权，
-- 知识图谱下钻、智能体聊天挂母本、写书挂载走同一个 hasReuseGrant 判定。
-- 钱路：平台统一定价（按字数分档，配置归库），扣中转站余额，平台全额入账，无分账。
-- 这里三张表各管一件事：
--   - book_unlock_config：开关 + 分档价 + 资格底线归库——改价改门槛不改代码，出事一键停牌；
--   - book_unlock_trade：交易流水（买家 / 档位 / 字数证据），note 与中转站余额流水对齐互指；
--   - notification：站内通知最小版（本期触发点 = 你的书被解锁；顶栏铃铛角标与列表共用）。
-- 授权不另建表：沿用 decon_reuse_grant（UNIQUE(asset_id, user_id) 天然防重复购买）。
-- 另给 book_catalog 补原书字数列（解锁定档与书目卡展示共用一个数据源）。
-- 全库规矩：无外键、无 JOIN，跨表按 ID 应用层关联；用户 id 与 asset.creator_user_id
-- 同一空间（= 中转站用户号）。

-- ── 一、解锁配置（平台单例，单行表）────────────────────────────────────
CREATE TABLE IF NOT EXISTS book_unlock_config (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- 总开关：false 时解锁入口整体下线（门禁维持原判定，前端不弹解锁卡）。
  enabled boolean NOT NULL DEFAULT false,
  -- 分档定价（jsonb 数组，按 min_words 升序）：
  --   [{"min_words":300000,"price_yuan":2},{"min_words":1000000,"price_yuan":10}]
  -- 命中规则：取 words >= min_words 的最后一档；低于首档 = 创作初期，不可解锁。
  tiers jsonb NOT NULL DEFAULT '[{"min_words":300000,"price_yuan":2},{"min_words":1000000,"price_yuan":10}]'::jsonb,
  -- 图谱实体底线：字数可灌水，实体从真实内容里抽不出来。低于此值视为创作初期。
  min_graph_entities integer NOT NULL DEFAULT 50,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);
INSERT INTO book_unlock_config (id) VALUES (1) ON CONFLICT DO NOTHING;

-- ── 二、交易流水（每笔解锁一行，只追加不改金额）────────────────────────
CREATE TABLE IF NOT EXISTS book_unlock_trade (
  id uuid PRIMARY KEY,
  asset_id bigint NOT NULL,
  asset_slug text NOT NULL,
  graph_id text NOT NULL DEFAULT '',
  buyer_user_id text NOT NULL,
  owner_user_id text,
  price numeric NOT NULL CHECK (price >= 0),
  words bigint,
  tier_label text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'paid' CHECK (status IN ('paid','refunded','failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS book_unlock_trade_buyer_idx ON book_unlock_trade (buyer_user_id, created_at DESC);

-- ── 三、站内通知（最小版：一个人一张时间线）────────────────────────────
CREATE TABLE IF NOT EXISTS notification (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id text NOT NULL,
  type text NOT NULL DEFAULT 'system',
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  ref jsonb NOT NULL DEFAULT '{}'::jsonb,
  read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notification_user_idx ON notification (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS notification_user_unread_idx ON notification (user_id) WHERE read = false;

-- ── 四、book_catalog 补原书字数（解锁定档 + 书目卡字数徽章共用）────────
ALTER TABLE book_catalog ADD COLUMN IF NOT EXISTS total_words bigint;
