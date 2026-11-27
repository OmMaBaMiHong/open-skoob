-- Bind an existing business resource to its durable conversation; no workflow or content changes.
CREATE TABLE IF NOT EXISTS agent_interaction_binding (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL CHECK (resource_kind IN ('book','source','screenplay')),
  resource_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id,resource_kind,resource_id)
);
CREATE INDEX IF NOT EXISTS agent_interaction_binding_session ON agent_interaction_binding(owner_id,session_id);
