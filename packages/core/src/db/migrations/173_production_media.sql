-- Scene/prop originals belong to a production project, not to a copied Agent.
-- Project and owner identities are logical references; no foreign keys or joins.
CREATE TABLE IF NOT EXISTS production_media (
  id BIGSERIAL PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  project_id BIGINT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('scene', 'prop')),
  media_type TEXT NOT NULL,
  object_key TEXT NOT NULL,
  file_name TEXT NOT NULL DEFAULT '',
  content_type TEXT NOT NULL DEFAULT '',
  byte_size BIGINT NOT NULL,
  prompt TEXT NOT NULL DEFAULT '',
  view TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'upload',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS production_media_owner_project_page
  ON production_media(owner_user_id, project_id, id DESC);
CREATE INDEX IF NOT EXISTS production_media_owner_project_kind_page
  ON production_media(owner_user_id, project_id, kind, id DESC);
