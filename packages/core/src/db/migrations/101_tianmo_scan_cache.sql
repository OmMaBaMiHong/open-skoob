-- 天魔扫榜报告缓存：同一批榜单样本 + 同一模型生成的报告直接复用（24 小时，读取方控制）。
-- 用户触发、按用户 Key 计费；命中缓存时仍为该用户落一份报告，但不再调用模型。
CREATE TABLE IF NOT EXISTS tianmo_scan_cache (
  cache_key text PRIMARY KEY,
  report jsonb NOT NULL,
  topics jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tianmo_scan_cache_time ON tianmo_scan_cache (created_at);
