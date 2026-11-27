-- Scheduling time is durable; an upstream outage does not occupy a worker.
ALTER TABLE agent_run ADD COLUMN IF NOT EXISTS available_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS idx_agent_run_runnable ON agent_run(available_at,created_at,id) WHERE status='queued' AND NOT cancel_requested;
CREATE INDEX IF NOT EXISTS idx_agent_run_active_session ON agent_run(session_id) WHERE status IN ('running','cancelling') AND lease_owner IS NOT NULL;
