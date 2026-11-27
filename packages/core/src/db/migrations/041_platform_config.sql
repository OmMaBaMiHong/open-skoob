-- 平台级配置（KV）—— 归数据库，不再散落在环境变量里。
-- 首个用途：OAuth 客户端密钥（oauth_client_secret），与 gaotk 中转站里
-- `skoob` 客户端的 secret 对齐。读取顺序：库优先，环境变量兜底（本地开发）。
CREATE TABLE IF NOT EXISTS platform_config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
