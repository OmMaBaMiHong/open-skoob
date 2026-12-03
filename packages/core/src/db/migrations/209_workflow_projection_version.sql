-- Track which event version the normalized step rows represent.
ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS projection_version integer;

CREATE INDEX IF NOT EXISTS workflow_streams_projected_mode_due
  ON workflow_streams (mode, status, next_run_at);

-- Upgrade installations that already applied the initial version of 208.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'workflow_steps' AND column_name = 'id'
  ) THEN
    ALTER TABLE workflow_steps ADD COLUMN id bigint GENERATED ALWAYS AS IDENTITY;
    ALTER TABLE workflow_steps ADD UNIQUE (workflow_id, step_id);
    ALTER TABLE workflow_steps DROP CONSTRAINT workflow_steps_pkey;
    ALTER TABLE workflow_steps ADD PRIMARY KEY (id);
    ALTER TABLE workflow_steps ADD FOREIGN KEY (workflow_id)
      REFERENCES workflow_streams(workflow_id) ON DELETE CASCADE NOT VALID;
  END IF;
END $$;
