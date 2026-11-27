-- 通用模型调用日志：每次物理请求（含失败与重试）一行，用于按节点/用户/步骤归因 token 消耗。
-- 观测语义：写入失败不影响调用；无正文、无密钥。与 deconstruction_cost_call（财务台账）分立。
CREATE TABLE IF NOT EXISTS llm_call_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  started_at timestamptz NOT NULL,
  duration_ms integer NOT NULL,
  owner_user_id text,
  book_id text,
  workflow_id text,
  step text,
  step_id text,
  node text,
  site text,
  service text NOT NULL,
  model text NOT NULL,
  status text NOT NULL CHECK (status IN ('succeeded', 'failed')),
  error text,
  prompt_tokens integer,
  cache_read_tokens integer,
  cache_write_tokens integer,
  completion_tokens integer,
  reasoning_tokens integer,
  gateway_request_id text
);
CREATE INDEX IF NOT EXISTS llm_call_log_time ON llm_call_log (started_at DESC);
CREATE INDEX IF NOT EXISTS llm_call_log_owner_time ON llm_call_log (owner_user_id, started_at DESC);
CREATE INDEX IF NOT EXISTS llm_call_log_node_time ON llm_call_log (node, started_at DESC);
CREATE INDEX IF NOT EXISTS llm_call_log_workflow ON llm_call_log (workflow_id, started_at);
