-- Targeted indexes for novel workflow hot paths:
-- 1. latestWorkflowEvent / readExecutionModel reverse lookups by (workflow_id, type)
-- 2. confirmedMaterialIds / confirmedStepOutputs excluding chapter_write & anchor
-- 3. workflow_streams lookups by book_id (continuation, transfer, sync)

CREATE INDEX IF NOT EXISTS idx_workflow_events_type_seq
  ON workflow_events (workflow_id, type, sequence DESC);

CREATE INDEX IF NOT EXISTS idx_workflow_steps_confirmed_materials
  ON workflow_steps (workflow_id, ordinal)
  WHERE status = 'confirmed' AND type NOT IN ('chapter_write', 'anchor');

CREATE INDEX IF NOT EXISTS idx_workflow_streams_book_id
  ON workflow_streams (book_id)
  WHERE book_id IS NOT NULL;
