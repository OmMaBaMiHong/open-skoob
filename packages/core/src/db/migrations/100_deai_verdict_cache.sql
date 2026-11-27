-- 天工检测结果缓存：同一文本 + 同一检测配置（检测层、审校模型、打分模型与标定、分段版本）
-- 直接复用结果。只缓存各层均未失败的完整结果；有效期由读取方控制（7 天）。
-- 检测记录（deai_record）照常按用户逐次落库，与缓存无关。
CREATE TABLE IF NOT EXISTS deai_verdict_cache (
  cache_key text PRIMARY KEY,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deai_verdict_cache_time ON deai_verdict_cache (created_at);
