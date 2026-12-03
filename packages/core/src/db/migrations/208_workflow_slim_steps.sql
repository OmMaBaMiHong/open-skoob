-- Keep the upgrade additive while the preceding application can still be running.
-- Current step state is rebuilt from workflow_events by PgWorkflowEventStore.

CREATE TABLE IF NOT EXISTS workflow_steps (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workflow_id     text NOT NULL REFERENCES workflow_streams(workflow_id) ON DELETE CASCADE,
  ordinal         integer NOT NULL,
  step_id         text NOT NULL,
  type            text NOT NULL,
  step_version    integer NOT NULL DEFAULT 1,
  requires_review boolean NOT NULL DEFAULT false,
  input_json      text NOT NULL DEFAULT '{}',
  status          text NOT NULL DEFAULT 'pending',
  attempt         integer NOT NULL DEFAULT 0,
  started_at      text,
  fingerprint     text,
  source_digest   text,
  artifacts_json  jsonb NOT NULL DEFAULT '[]'::jsonb,
  output_json     jsonb,
  error           text,
  review_feedback text,
  usage_json      jsonb NOT NULL DEFAULT '{"tokens":0,"costUsd":0}'::jsonb,
  UNIQUE (workflow_id, step_id)
);

CREATE INDEX IF NOT EXISTS idx_workflow_steps_ordinal
  ON workflow_steps (workflow_id, ordinal);

CREATE INDEX IF NOT EXISTS idx_workflow_steps_type
  ON workflow_steps (workflow_id, type);

ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS mode text;
ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS created_at text;
ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS current_step_id text;
ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS usage_json jsonb NOT NULL DEFAULT '{"tokens":0,"costUsd":0}'::jsonb;
ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS auto_resume_count integer NOT NULL DEFAULT 0;

ALTER TABLE workflow_events ADD COLUMN IF NOT EXISTS step_id text;

CREATE INDEX IF NOT EXISTS idx_workflow_events_step
  ON workflow_events (workflow_id, step_id, sequence DESC)
  WHERE step_id IS NOT NULL;
