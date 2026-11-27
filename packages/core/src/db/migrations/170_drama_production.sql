-- Production projects are private owner-scoped workspaces. Script/source identities
-- are logical references; large immutable document snapshots stay in object storage.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'asset'::regclass
       AND conname = 'asset_type_check'
       AND pg_get_constraintdef(oid) LIKE '%production_workflow%'
  ) THEN
    ALTER TABLE asset DROP CONSTRAINT IF EXISTS asset_type_check;
    ALTER TABLE asset ADD CONSTRAINT asset_type_check
      CHECK (type IN ('book','genre','agent','setting','team','author','skill','prompt_template','strategy','production_workflow'));
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS production_project (
  id BIGSERIAL PRIMARY KEY,
  owner_user_id TEXT NOT NULL CHECK (length(btrim(owner_user_id)) > 0),
  client_request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  title TEXT NOT NULL,
  form TEXT NOT NULL CHECK (form IN ('short_drama','motion_comic')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('screenplay_episode','book','source','short')),
  source_id TEXT NOT NULL,
  source_ref JSONB NOT NULL,
  document_revision INTEGER NOT NULL CHECK (document_revision > 0),
  document_key TEXT NOT NULL,
  document_sha256 TEXT NOT NULL CHECK (document_sha256 ~ '^[a-f0-9]{64}$'),
  template_asset_id BIGINT,
  template_version INTEGER CHECK (template_version IS NULL OR template_version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_user_id, client_request_id)
);
CREATE INDEX IF NOT EXISTS production_project_owner_page
  ON production_project(owner_user_id, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS production_document_version (
  id BIGSERIAL PRIMARY KEY,
  owner_user_id TEXT NOT NULL CHECK (length(btrim(owner_user_id)) > 0),
  project_id BIGINT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  document_key TEXT NOT NULL,
  document_sha256 TEXT NOT NULL CHECK (document_sha256 ~ '^[a-f0-9]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, revision)
);
CREATE INDEX IF NOT EXISTS production_document_version_owner_project
  ON production_document_version(owner_user_id, project_id, revision DESC);
