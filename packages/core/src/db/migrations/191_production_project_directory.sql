-- Derived directory metadata is updated with the existing immutable document pointer.
-- No screenplay, media, project identity or document revision is rewritten.
ALTER TABLE production_project ADD COLUMN IF NOT EXISTS directory_summary JSONB;
