-- A copied event stream stays fenced until the other runtime acknowledges the handoff.
ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS execution_fence TEXT;
