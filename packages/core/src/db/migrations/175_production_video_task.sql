-- Production jobs keep their own durable provider handle. No foreign keys or joins.
CREATE TABLE IF NOT EXISTS production_video_task (
  id BIGSERIAL PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  project_id BIGINT NOT NULL,
  client_request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','submitting','pending','completed','failed','uncertain','recoverable')),
  request JSONB NOT NULL,
  source_snapshot JSONB NOT NULL,
  connection JSONB NOT NULL,
  provider_request_id TEXT,
  original_recovery_id TEXT NOT NULL,
  media_id BIGINT,
  actual_duration_seconds DOUBLE PRECISION,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(owner_user_id, project_id, client_request_id)
);
CREATE INDEX IF NOT EXISTS production_video_task_owner_project_page ON production_video_task(owner_user_id, project_id, id DESC);
ALTER TABLE production_media DROP CONSTRAINT IF EXISTS production_media_kind_check;
ALTER TABLE production_media ADD CONSTRAINT production_media_kind_check CHECK (kind IN ('scene','prop','shot'));
