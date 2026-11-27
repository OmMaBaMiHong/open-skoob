-- 拆解师体系与拆书资产复用分账（v1）。
--
-- 拆书产物是平台资产（asset, origin='deconstructed'）：第二个人要拆同一本书时，
-- 可以付费复用已有拆解，价款按配置比例分给原作者（钱走中转站余额结算，
-- skoob 只记商业事实，不建钱包）。这里三张表各管一件事：
--   - decon_reuse_config：分成比例与总开关归库——改比例不改代码，出事一键停牌；
--   - decon_reuse_trade：交易流水，买家扣款 / 作者到账 / 平台留存逐笔可对账，
--     note 与中转站余额流水的备注对齐（同一 trade 号），两端能互相指认；
--   - decon_reuse_grant：复用所得"挂到名下"的凭据，UNIQUE(asset_id, user_id)
--     天然防重复购买。
-- 全库规矩：无外键、无 JOIN，跨表按 ID 应用层关联；买家/卖家 id 与
-- asset.creator_user_id 同一空间（= 中转站用户号），admin 调余额接口直接可用。

-- ── 一、分成配置（平台单例，单行表）────────────────────────────────────
CREATE TABLE IF NOT EXISTS decon_reuse_config (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- 总开关：false 时复用入口整体下线（接口拒答、前端不弹）。
  enabled boolean NOT NULL DEFAULT false,
  -- 复用价 = max(最低价, 原拆书成本 × 此系数)。0.625 = 作者拿回成本一半、平台抽两成。
  reuse_price_ratio numeric NOT NULL DEFAULT 0.625 CHECK (reuse_price_ratio > 0),
  -- 作者得复用价的比例（平台得其余）。
  author_share_ratio numeric NOT NULL DEFAULT 0.8
    CHECK (author_share_ratio > 0 AND author_share_ratio < 1),
  -- 最低复用价：太小的扣款没有意义，也挡住接近零成本资产的薅羊毛。
  min_reuse_price numeric NOT NULL DEFAULT 0.5 CHECK (min_reuse_price >= 0),
  -- 定价成本口径：取成本台账哪一列（actual=实付 / estimated=预估 / total=两者之和）。
  cost_basis text NOT NULL DEFAULT 'actual' CHECK (cost_basis IN ('actual','estimated','total')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);
INSERT INTO decon_reuse_config (id) VALUES (1) ON CONFLICT DO NOTHING;

-- ── 二、交易流水（每笔复用一行，只追加不改金额）────────────────────────
CREATE TABLE IF NOT EXISTS decon_reuse_trade (
  id uuid PRIMARY KEY,
  asset_id bigint NOT NULL,
  asset_slug text NOT NULL,
  buyer_user_id text NOT NULL,
  seller_user_id text NOT NULL,
  price numeric NOT NULL CHECK (price >= 0),
  author_credit numeric NOT NULL CHECK (author_credit >= 0),
  platform_fee numeric NOT NULL CHECK (platform_fee >= 0),
  -- paid_pending_credit = 买家已扣、作者待加（常态只停留几秒）；
  -- completed = 分账完成；credit_failed = 加款失败，进待补名单。
  status text NOT NULL DEFAULT 'paid_pending_credit'
    CHECK (status IN ('paid_pending_credit','completed','credit_failed')),
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS decon_reuse_trade_buyer_idx
  ON decon_reuse_trade (buyer_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS decon_reuse_trade_seller_idx
  ON decon_reuse_trade (seller_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS decon_reuse_trade_asset_idx ON decon_reuse_trade (asset_id);
-- 待补名单扫描：重试只找未结清的行。
CREATE INDEX IF NOT EXISTS decon_reuse_trade_pending_idx
  ON decon_reuse_trade (created_at) WHERE status IN ('paid_pending_credit','credit_failed');

-- ── 三、复用授权（谁把哪个资产挂到了名下）──────────────────────────────
CREATE TABLE IF NOT EXISTS decon_reuse_grant (
  id bigserial PRIMARY KEY,
  asset_id bigint NOT NULL,
  asset_slug text NOT NULL,
  user_id text NOT NULL,
  trade_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (asset_id, user_id)
);
CREATE INDEX IF NOT EXISTS decon_reuse_grant_user_idx
  ON decon_reuse_grant (user_id, created_at DESC);
