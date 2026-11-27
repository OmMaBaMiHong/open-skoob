CREATE INDEX IF NOT EXISTS idx_general_run_history ON agent_run(owner_id,session_id,id DESC);
CREATE INDEX IF NOT EXISTS idx_general_events_run ON agent_public_event(owner_id,session_id,run_id,seq);
