-- Non-video business task facts. The original Agent ledger remains the only Agent
-- run/step/observer owner; this table is neither a second queue nor an Agent run.
CREATE TABLE IF NOT EXISTS production_execution_task (
  id BIGSERIAL PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  project_id BIGINT NOT NULL,
  episode_id TEXT,
  node_id TEXT,
  shot_id TEXT,
  dialogue_id TEXT,
  document_revision INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('image','audio','lipsync','comfy','render','export')),
  client_request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','submitting','pending','completed','failed','uncertain','recoverable','cancelled')),
  request_snapshot JSONB NOT NULL,
  execution_context JSONB NOT NULL,
  provider_request_id TEXT,
  original_recovery_id TEXT NOT NULL,
  media_id BIGINT,
  output_manifest JSONB,
  error TEXT,
  dispatch_requested_at TIMESTAMPTZ,
  cancel_requested_at TIMESTAMPTZ,
  cancel_receipt JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(owner_user_id,project_id,client_request_id)
);
CREATE INDEX IF NOT EXISTS production_execution_owner_project_page ON production_execution_task(owner_user_id,project_id,id DESC);
CREATE INDEX IF NOT EXISTS production_execution_recovery ON production_execution_task(status,id)
  WHERE status IN ('queued','submitting','pending','uncertain','recoverable');
CREATE INDEX IF NOT EXISTS production_execution_owner_project_node ON production_execution_task(owner_user_id,project_id,node_id,id DESC)
  WHERE node_id IS NOT NULL;
