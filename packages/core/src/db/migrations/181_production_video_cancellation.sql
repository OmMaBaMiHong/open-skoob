-- Cancellation intent is distinct from a confirmed stop. Existing jobs keep their IDs and receipts.
ALTER TABLE production_video_task ADD COLUMN IF NOT EXISTS dispatch_requested_at TIMESTAMPTZ;
-- All jobs created before this migration were dispatched by the original create entry point.
UPDATE production_video_task SET dispatch_requested_at=created_at WHERE dispatch_requested_at IS NULL;
ALTER TABLE production_video_task ADD COLUMN IF NOT EXISTS cancel_requested_at TIMESTAMPTZ;
ALTER TABLE production_video_task ADD COLUMN IF NOT EXISTS cancel_receipt JSONB;
ALTER TABLE production_video_task DROP CONSTRAINT IF EXISTS production_video_task_status_check;
ALTER TABLE production_video_task ADD CONSTRAINT production_video_task_status_check
  CHECK (status IN ('queued','submitting','pending','completed','failed','uncertain','recoverable','cancelled'));
CREATE INDEX IF NOT EXISTS production_video_task_recovery
  ON production_video_task (updated_at, id)
  WHERE status IN ('queued','submitting','pending','uncertain','recoverable');
