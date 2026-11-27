-- 天工AI检测记录（2026-09-09：检测结果持久化，用户裁决）。
-- 每次检测成功入库一条：同一段文本测三次就是三条，互不覆盖。
-- user_id 归属校验在应用层（全库无外键，见 graph-assets.md §一 / 迁移 049）。
-- result 存完整检测响应 JSON（AIGC 值/三路信号/审校师证据/文体指标/规则命中/词汇建议），
-- 报告下载与详情回放都以它为准——页面展示什么，报告就是什么。
-- 不含改写：改写是独立功能，不产生检测记录。
CREATE TABLE IF NOT EXISTS deai_detection (
  id           BIGSERIAL PRIMARY KEY,
  user_id      TEXT NOT NULL,
  source       TEXT NOT NULL DEFAULT 'page',      -- 'page' = 检测页手动 / 'chapter' = 写书页章节内嵌
  source_label TEXT NOT NULL DEFAULT '',           -- 来源展示名（章节块标签等），空=不显示
  content      TEXT NOT NULL,                      -- 检测的原文全文（详情回放/报告用）
  language     TEXT,                               -- 'zh' | 'en' | NULL
  aigc_value   REAL,                               -- 融合 AIGC 值 0–1，模型侧信号全缺席时 NULL
  band         TEXT,                               -- 'human' | 'suspect' | 'ai' | NULL
  result       JSONB NOT NULL,                     -- POST /deai/verdict 的完整响应
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deai_detection_user_idx ON deai_detection (user_id, created_at DESC);
