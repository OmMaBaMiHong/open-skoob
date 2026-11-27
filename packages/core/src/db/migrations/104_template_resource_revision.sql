-- Durable candidates for genre, character-archetype, and world-setting resources.
-- Rows intentionally have no FK: a candidate must survive failures before an
-- asset_version is promoted and remains the retry record for that revision.
ALTER TABLE asset ADD COLUMN IF NOT EXISTS review_reason TEXT;

CREATE TABLE IF NOT EXISTS template_resource_revision (
  id             BIGSERIAL PRIMARY KEY,
  asset_id       BIGINT NOT NULL,
  owner_id       TEXT NOT NULL,
  source_id      TEXT NOT NULL,
  resource_type  TEXT NOT NULL CHECK (resource_type IN ('genre','agent','setting')),
  slug           TEXT NOT NULL,
  revision       TEXT NOT NULL CHECK (revision ~ '^[0-9a-f]{64}$'),
  graph_id       TEXT NOT NULL,
  bundle         JSONB NOT NULL,
  original_text  TEXT,
  official       BOOLEAN NOT NULL DEFAULT false,
  state          TEXT NOT NULL CHECK (state IN ('draft','ingesting','ready','failed')),
  error          TEXT,
  version        INTEGER,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, source_id, revision),
  UNIQUE (graph_id)
);

ALTER TABLE template_resource_revision ADD COLUMN IF NOT EXISTS original_text TEXT;

CREATE INDEX IF NOT EXISTS template_resource_revision_asset_idx
  ON template_resource_revision (asset_id, created_at DESC);
CREATE INDEX IF NOT EXISTS template_resource_revision_owner_idx
  ON template_resource_revision (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS template_resource_revision_ready_idx
  ON template_resource_revision (resource_type, asset_id, version DESC)
  WHERE state = 'ready';
