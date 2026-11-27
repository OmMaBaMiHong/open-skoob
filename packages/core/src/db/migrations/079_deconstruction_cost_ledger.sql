-- 财务事实独立于书的生命周期：无级联删除，无正文/密钥。
CREATE TABLE IF NOT EXISTS deconstruction_cost_run (
  id uuid PRIMARY KEY, slug text NOT NULL, title text NOT NULL, owner_user_id text,
  source_revision text NOT NULL, workflow_id text NOT NULL,
  chapter_count integer NOT NULL CHECK (chapter_count >= 0),
  word_count bigint NOT NULL CHECK (word_count >= 0),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','completed','partial','failed')),
  started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS cost_run_slug_time ON deconstruction_cost_run (slug, started_at DESC);
CREATE INDEX IF NOT EXISTS cost_run_time ON deconstruction_cost_run (started_at DESC, id);
CREATE TABLE IF NOT EXISTS deconstruction_cost_call (
  id uuid PRIMARY KEY, run_id uuid NOT NULL, logical_call_id uuid NOT NULL,
  stage text NOT NULL, substep text NOT NULL, service text NOT NULL, model text NOT NULL,
  gateway_request_id text UNIQUE, status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed')),
  prompt_tokens bigint, completion_tokens bigint, cache_read_tokens bigint, cache_write_tokens bigint,
  reasoning_tokens bigint, total_tokens bigint,
  estimated_usd numeric(24,12) CHECK (estimated_usd >= 0),
  actual_usd numeric(24,12) CHECK (actual_usd >= 0), total_usd numeric(24,12) CHECK (total_usd >= 0),
  note text NOT NULL DEFAULT '', voided boolean NOT NULL DEFAULT false,
  started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz, duration_ms bigint
);
CREATE INDEX IF NOT EXISTS cost_call_run_stage ON deconstruction_cost_call (run_id, stage, started_at, id);
CREATE TABLE IF NOT EXISTS deconstruction_cost_receipt (
  call_id uuid PRIMARY KEY, gateway text NOT NULL, external_id text NOT NULL,
  request_id text NOT NULL UNIQUE, owner_user_id text NOT NULL, model text NOT NULL,
  total_usd numeric(24,12) NOT NULL CHECK (total_usd >= 0),
  actual_usd numeric(24,12) NOT NULL CHECK (actual_usd >= 0),
  imported_at timestamptz NOT NULL DEFAULT now(), imported_by text NOT NULL,
  UNIQUE (gateway, external_id)
);
CREATE TABLE IF NOT EXISTS deconstruction_cost_audit (
  id bigserial PRIMARY KEY, call_id uuid NOT NULL, actor text NOT NULL,
  action text NOT NULL CHECK (action IN ('receipt','note','void','restore')),
  reason text NOT NULL, before_value jsonb, after_value jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cost_audit_call ON deconstruction_cost_audit (call_id, id);
