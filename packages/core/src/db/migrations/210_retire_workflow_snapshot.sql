-- Apply after the preceding application instances have stopped.
-- workflow_events remains the source for rebuilding existing step state.
ALTER TABLE workflow_streams DROP COLUMN IF EXISTS snapshot_json;
