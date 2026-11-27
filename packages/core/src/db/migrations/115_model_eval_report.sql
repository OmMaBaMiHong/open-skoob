-- 模型评测报告（benchmark.soloent.ai 采集，公共数据）。
-- 与用户隔离的 tianmo_scan_report 不同：slug 是主键，公共可见。
-- detail JSONB 存完整模型排行、五维拆解、稳定性、成本、AI感句式等全量数据。
CREATE TABLE IF NOT EXISTS model_eval_report (
  slug            TEXT PRIMARY KEY,            -- crossgenre_3rounds / prosewriting_xianxia ...
  period          TEXT NOT NULL,               -- 第 05 期
  period_number   INTEGER NOT NULL DEFAULT 0,  -- 5
  date            TEXT NOT NULL,               -- 2026.09.04
  title           TEXT NOT NULL,
  summary         TEXT NOT NULL DEFAULT '',
  tags            TEXT[] NOT NULL DEFAULT '{}',
  stats           TEXT[] NOT NULL DEFAULT '{}',
  metrics         JSONB NOT NULL DEFAULT '{}'::jsonb,
  models          JSONB NOT NULL DEFAULT '[]'::jsonb,
  dims            JSONB NOT NULL DEFAULT '[]'::jsonb,
  works           JSONB NOT NULL DEFAULT '[]'::jsonb,
  work_texts      JSONB NOT NULL DEFAULT '{}'::jsonb,
  comments        JSONB NOT NULL DEFAULT '[]'::jsonb,
  recs            JSONB NOT NULL DEFAULT '{}'::jsonb,
  patterns        JSONB NOT NULL DEFAULT '[]'::jsonb,
  url             TEXT NOT NULL DEFAULT '',
  detail_crawled_at TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_model_eval_report_period ON model_eval_report (period_number DESC);
