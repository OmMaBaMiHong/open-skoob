-- 拆书分享令牌：/share/decon/:token 匿名只读视图的钥匙。
--
-- 分享链接与「公开」解耦（拆解师体系 2026-09-26）：公开是捐给平台列表，
-- 分享是只把这本书给持链接的人看。资产本身置为 unlisted（有链接可看、
-- 站内搜不到、不进公开列表），token 是那条链接的唯一凭据——不可猜、可吊销
-- （删行即失效）。无外键，asset_id 应用层关联。

CREATE TABLE IF NOT EXISTS decon_share_token (
  token text PRIMARY KEY,
  asset_id bigint NOT NULL,
  -- 一条资产一条分享链接：重复点「分享」不换链接，海报不用重做。
  slug text NOT NULL UNIQUE,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS decon_share_token_slug_idx ON decon_share_token (slug);
