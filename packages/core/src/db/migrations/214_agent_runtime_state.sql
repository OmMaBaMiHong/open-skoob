-- New native sessions store step receipts, drafts and compaction snapshots here.
-- Previously opened Pi sessions continue in their original WAL.
CREATE TABLE IF NOT EXISTS agent_runtime_state (
  id BIGSERIAL PRIMARY KEY,
  scope TEXT NOT NULL UNIQUE,
  state JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
