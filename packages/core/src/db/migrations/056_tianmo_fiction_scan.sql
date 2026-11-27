-- 天魔扫榜底座（2026-09-10 计划 G0/G2）：
-- ① 榜单领域字段（用户裁决：下游消费靠它路由——
--    fiction 网文 → 热点榜网文分类直出 + 扫榜分析；
--    news  新闻 → tianmo_topic 聚合 → 脑洞卡）。
--    存量行全部是新闻热榜，默认 'news'。
-- ② 扫榜报告表：/scan 页的分析产物（Openwrite 扫榜方法论：
--    频次统计 + 编码分析 + 选题决策），按用户隔离、入库可回看。
ALTER TABLE hotboard_snapshot ADD COLUMN IF NOT EXISTS domain TEXT NOT NULL DEFAULT 'news';
ALTER TABLE tianmo_hot_item   ADD COLUMN IF NOT EXISTS domain TEXT NOT NULL DEFAULT 'news';
CREATE INDEX IF NOT EXISTS idx_tianmo_item_domain ON tianmo_hot_item (domain, board_id, rank);

CREATE TABLE IF NOT EXISTS tianmo_scan_report (
  id           BIGSERIAL PRIMARY KEY,
  user_id      TEXT NOT NULL,
  -- 长篇 long / 短篇 short（Openwrite 两套维度策略）
  mode         TEXT NOT NULL,
  -- 本次扫榜的平台/榜单标识（如 qidian-fiction-yuepiao 或平台组）
  board_ids    JSONB NOT NULL DEFAULT '[]'::jsonb,
  platform     TEXT NOT NULL DEFAULT '',
  -- 样本条数与质量标注（数据稀疏等，对齐上游质量门）
  sample_count INTEGER NOT NULL DEFAULT 0,
  quality_note TEXT,
  status       TEXT NOT NULL DEFAULT 'succeeded',
  error        TEXT,
  -- 报告正文（Openwrite Phase 3 模板：市场概况/题材(情绪)热度排行/新题材信号/
  -- 经典题材动态/新元素提取/关键数据洞察/值得关注的方向/一句话）
  report       JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- 选题决策（Phase 4 四步：能爆原因(假设)/市场验证/差异化定位/可行性+风险+验证动作，2-3 个）
  topics       JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tianmo_scan_report_user
  ON tianmo_scan_report (user_id, created_at DESC);
