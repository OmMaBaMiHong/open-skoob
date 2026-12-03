CREATE INDEX IF NOT EXISTS idx_workflow_steps_unfinished
  ON workflow_steps (workflow_id, ordinal)
  WHERE status NOT IN ('confirmed', 'cancelled');
