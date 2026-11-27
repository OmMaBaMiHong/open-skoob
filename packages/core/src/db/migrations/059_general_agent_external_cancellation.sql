-- Waiting on an external job does not occupy the conversation's model lease.
-- Cancelling such a job must coexist with a newer conversational turn.
DROP INDEX IF EXISTS agent_run_single_active;
CREATE UNIQUE INDEX agent_run_single_active ON agent_run(session_id)
  WHERE status IN ('running','cancelling') AND lease_owner IS NOT NULL;
