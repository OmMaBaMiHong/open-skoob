CREATE TABLE IF NOT EXISTS agent_artifact_preview (
  token_hash text PRIMARY KEY,
  owner_id text NOT NULL,
  session_id text NOT NULL,
  artifact_id text NOT NULL,
  artifact_revision integer NOT NULL CHECK (artifact_revision > 0),
  artifact_hash text NOT NULL,
  entry_path text NOT NULL,
  workspace_id text,
  workspace_revision integer,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((workspace_id IS NULL) = (workspace_revision IS NULL))
);
CREATE INDEX IF NOT EXISTS agent_artifact_preview_session ON agent_artifact_preview(owner_id, session_id);
CREATE INDEX IF NOT EXISTS agent_artifact_preview_expiry ON agent_artifact_preview(expires_at);
