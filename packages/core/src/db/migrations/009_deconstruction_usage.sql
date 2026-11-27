-- 拆书 usage 入账（P1-5）
--
-- 档案生成一次要烧几百次模型调用，此前 token/成本只活在日志里，
-- 查账时查无此事。这里给书目与资产各留两列，由 reportUsage 增量累加。

ALTER TABLE book_catalog
  ADD COLUMN IF NOT EXISTS usage_tokens   BIGINT        NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS usage_cost_usd NUMERIC(12,6) NOT NULL DEFAULT 0;

ALTER TABLE asset
  ADD COLUMN IF NOT EXISTS usage_tokens   BIGINT        NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS usage_cost_usd NUMERIC(12,6) NOT NULL DEFAULT 0;
