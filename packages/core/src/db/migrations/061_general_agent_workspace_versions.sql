CREATE TABLE IF NOT EXISTS agent_workspace_version (
  workspace_id text NOT NULL, revision integer NOT NULL CHECK(revision > 0),
  manifest_ref jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,revision)
);

-- Existing rows identify their latest durable checkpoint; never invent a
-- historical version or claim that an unrecorded file has been backed up.
INSERT INTO agent_workspace_version(workspace_id,revision,manifest_ref)
SELECT id,revision,manifest_ref FROM agent_workspace
WHERE manifest_ref->>'kind'='managed_workspace_snapshot'
ON CONFLICT(workspace_id,revision) DO NOTHING;
