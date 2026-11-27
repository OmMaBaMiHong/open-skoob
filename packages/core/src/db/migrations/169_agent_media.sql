-- Agent-owned source media. `agent_id` is a logical link to agent.id;
-- cross-module records intentionally have no database foreign key.
CREATE TABLE IF NOT EXISTS agent_media (
  id BIGSERIAL PRIMARY KEY,
  agent_id BIGINT NOT NULL,
  media_type TEXT NOT NULL,
  object_key TEXT,
  voice_ref TEXT,
  view TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'upload',
  file_name TEXT NOT NULL DEFAULT '',
  content_type TEXT NOT NULL DEFAULT '',
  byte_size BIGINT,
  created_by_user_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((object_key IS NOT NULL AND voice_ref IS NULL) OR (object_key IS NULL AND voice_ref IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS agent_media_agent_created_idx
  ON agent_media (agent_id, created_at, id);
