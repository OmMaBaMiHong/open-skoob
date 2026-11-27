CREATE TABLE IF NOT EXISTS agent_running_preview (
  id text PRIMARY KEY,
  owner_id text NOT NULL,
  session_id text NOT NULL,
  run_id text NOT NULL,
  step_key text NOT NULL,
  source_workspace_id text NOT NULL,
  source_revision integer NOT NULL CHECK(source_revision > 0),
  source_hash text NOT NULL,
  runner_id text NOT NULL,
  workspace_id text NOT NULL,
  incarnation text,
  request_id text NOT NULL,
  request jsonb NOT NULL,
  input_hash text NOT NULL,
  job_id text,
  status text NOT NULL CHECK(status IN ('starting','ready','stopping','stopped','failed','interrupted')),
  stop_requested boolean NOT NULL DEFAULT false,
  failure jsonb,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(run_id,step_key)
);
CREATE INDEX IF NOT EXISTS agent_running_preview_session ON agent_running_preview(owner_id,session_id);
CREATE INDEX IF NOT EXISTS agent_running_preview_active ON agent_running_preview(status,updated_at);
ALTER TABLE agent_artifact_preview ADD COLUMN IF NOT EXISTS running_preview_id text;
