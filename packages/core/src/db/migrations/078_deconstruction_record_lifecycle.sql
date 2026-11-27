-- Personal task lifecycle is independent from reusable knowledge/assets.
-- A completed purge retains only an anonymous tombstone to reject late writes.
CREATE TABLE IF NOT EXISTS deconstruction_record_lifecycle (
  slug TEXT PRIMARY KEY,
  owner_user_id TEXT,
  deleted_at TIMESTAMPTZ,
  purge_state TEXT CHECK (purge_state IN ('deleting','done')),
  source_snapshot JSONB NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deconstruction_record_owner_idx
  ON deconstruction_record_lifecycle(owner_user_id, deleted_at);

-- No cascading relation to the personal task. Source identity remains meaningful
-- after removing its upload, while public/private access remains on the asset.
CREATE TABLE IF NOT EXISTS deconstruction_asset_origin (
  asset_id BIGINT NOT NULL,
  source_slug TEXT NOT NULL,
  source_title TEXT NOT NULL,
  source_revision TEXT,
  origin_removed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(asset_id, source_slug)
);
