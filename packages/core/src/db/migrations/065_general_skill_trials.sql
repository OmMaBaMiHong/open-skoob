-- Candidate bytes stay in immutable workspace checkpoints. This table binds
-- one parent tool call to one isolated sample run and its execution evidence.
CREATE TABLE IF NOT EXISTS agent_skill_trial (
  id text PRIMARY KEY,
  owner_id text NOT NULL,
  parent_session_id text NOT NULL,
  parent_run_id text NOT NULL,
  step_key text NOT NULL,
  request_hash text NOT NULL,
  request jsonb NOT NULL,
  package_hash text NOT NULL,
  sample_resources jsonb NOT NULL,
  child_session_id text NOT NULL UNIQUE,
  child_run_id text,
  child_input jsonb,
  status text NOT NULL DEFAULT 'preparing' CHECK(status IN ('preparing','running','succeeded','failed','cancelled')),
  evidence jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(parent_run_id,step_key)
);
CREATE INDEX IF NOT EXISTS agent_skill_trial_owner ON agent_skill_trial(owner_id,parent_session_id);
