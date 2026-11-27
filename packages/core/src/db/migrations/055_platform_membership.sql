-- 中转站拥有订阅；本平台配置分组权益并缓存短时订阅快照。
CREATE TABLE IF NOT EXISTS membership_group (
  group_id bigint PRIMARY KEY CHECK (group_id > 0),
  name text NOT NULL,
  entitlements text[] NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS membership_snapshot (
  user_id text PRIMARY KEY,
  subscriptions jsonb NOT NULL DEFAULT '[]',
  synced_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE asset ADD COLUMN IF NOT EXISTS required_entitlement text;

-- 一次性 OAuth 浏览器交接：不把访问令牌放进跳转 URL。
CREATE TABLE IF NOT EXISTS oauth_handoff (
  code_hash text PRIMARY KEY,
  browser_hash text NOT NULL,
  payload jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_handoff_expiry_idx ON oauth_handoff(expires_at);
