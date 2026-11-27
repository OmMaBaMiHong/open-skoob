-- Private derivative projects; source books, agents and their workflows stay authoritative.
CREATE TABLE IF NOT EXISTS screenplay_project (
  id BIGSERIAL PRIMARY KEY,
  owner_user_id TEXT NOT NULL CHECK (length(btrim(owner_user_id)) > 0),
  client_request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('adapt','original')),
  form TEXT NOT NULL CHECK (form IN ('short_drama','motion_comic')),
  source_kind TEXT CHECK (source_kind IN ('book','source','short')),
  source_id TEXT,
  source_graph_id TEXT,
  snapshot_key TEXT NOT NULL,
  snapshot_sha256 TEXT NOT NULL,
  source_summary JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_user_id, client_request_id),
  CHECK ((mode='original' AND source_kind IS NULL AND source_id IS NULL)
      OR (mode='adapt' AND source_kind IS NOT NULL AND source_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS screenplay_project_owner_page ON screenplay_project(owner_user_id,id DESC);
CREATE TABLE IF NOT EXISTS screenplay_episode (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  owner_user_id TEXT NOT NULL CHECK (length(btrim(owner_user_id)) > 0),
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  document_id TEXT NOT NULL,
  draft_revision INTEGER NOT NULL DEFAULT 0,
  accepted_revision INTEGER,
  title TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id,ordinal), UNIQUE (project_id,document_id)
);
CREATE INDEX IF NOT EXISTS screenplay_episode_owner_page ON screenplay_episode(owner_user_id,project_id,ordinal);
CREATE TABLE IF NOT EXISTS screenplay_version (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  episode_id BIGINT NOT NULL,
  owner_user_id TEXT NOT NULL CHECK (length(btrim(owner_user_id)) > 0),
  revision INTEGER NOT NULL CHECK (revision > 0),
  body_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  source_refs JSONB NOT NULL,
  agent_uids TEXT[] NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('model','manual','import')),
  graph_status TEXT NOT NULL DEFAULT 'pending' CHECK (graph_status IN ('pending','ready','failed')),
  graph_attempts INTEGER NOT NULL DEFAULT 0,
  graph_retry_at TIMESTAMPTZ,
  graph_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (episode_id,revision)
);
CREATE INDEX IF NOT EXISTS screenplay_version_owner_lookup ON screenplay_version(owner_user_id,episode_id,revision DESC);
CREATE INDEX IF NOT EXISTS screenplay_version_graph_pending ON screenplay_version(graph_retry_at,id) WHERE graph_status <> 'ready';
CREATE INDEX IF NOT EXISTS screenplay_project_source_lookup ON screenplay_project(owner_user_id,source_kind,source_id);
CREATE INDEX IF NOT EXISTS screenplay_version_owner_pending ON screenplay_version(owner_user_id,id) WHERE graph_status <> 'ready';
