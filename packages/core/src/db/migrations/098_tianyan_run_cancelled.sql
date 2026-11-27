-- Explicit caller cancellation is not a failed model execution.
ALTER TABLE tianyan_run DROP CONSTRAINT IF EXISTS tianyan_run_status_check;
ALTER TABLE tianyan_run ADD CONSTRAINT tianyan_run_status_check
  CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled'));
