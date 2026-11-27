-- Only a small set of unacknowledged reports needs parent-receipt reconciliation.
CREATE INDEX IF NOT EXISTS agent_subtasks_pending_consumption ON agent_subtasks(slug)
  WHERE status='completed' AND delivery_stage='validated' AND NOT cancel_requested;
