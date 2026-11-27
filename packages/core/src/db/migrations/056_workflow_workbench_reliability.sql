-- Model permits are short-lived rows. No database connection is held during generation.
CREATE TABLE IF NOT EXISTS model_call_leases (
  id text PRIMARY KEY,
  scopes text[] NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS model_call_leases_expiry ON model_call_leases (expires_at);

CREATE TABLE IF NOT EXISTS workbench_streams (book_id text PRIMARY KEY, version bigint NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS workbench_events (
  book_id text NOT NULL, sequence bigint NOT NULL, event text NOT NULL,
  data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, sequence)
);
CREATE INDEX IF NOT EXISTS workbench_events_created ON workbench_events (created_at);
ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS snapshot_json jsonb;
ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS status text;
ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS book_id text;
ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS next_run_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS workflow_streams_due ON workflow_streams (status, next_run_at);
CREATE INDEX IF NOT EXISTS workflow_streams_runnable ON workflow_streams (status, workflow_id);

