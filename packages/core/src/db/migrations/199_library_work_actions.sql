ALTER TABLE screenplay_project ADD COLUMN IF NOT EXISTS library_deleted_at timestamptz;
ALTER TABLE production_project ADD COLUMN IF NOT EXISTS library_deleted_at timestamptz;

CREATE TABLE IF NOT EXISTS library_work_template (
  id bigserial PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('long','short','screenplay')),
  work_id text NOT NULL,
  owner_user_id text NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  sections jsonb NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, work_id, owner_user_id)
);
