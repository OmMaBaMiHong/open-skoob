-- Assets, file content, versions and subscriptions remain the Skill source of
-- truth. This receipt only deduplicates mutations from a recoverable Agent run.
CREATE TABLE IF NOT EXISTS agent_skill_operation (
  run_id text NOT NULL,
  step_key text NOT NULL,
  owner_id text NOT NULL,
  session_id text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('save','restore')),
  input_hash text NOT NULL,
  asset_id bigint NOT NULL,
  version integer NOT NULL CHECK(version > 0),
  package_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(run_id,step_key)
);
