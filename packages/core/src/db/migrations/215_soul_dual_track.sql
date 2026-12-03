-- 215: Dual-track Soul + Memory schema (Layer 1 Canon vs Layer 2 Living Soul)
-- No foreign keys (per project DB rule); numeric BIGSERIAL PK.

CREATE TABLE IF NOT EXISTS soul_subject_book (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  subject_namespace TEXT NOT NULL CHECK (subject_namespace IN ('agent', 'user_assistant')),
  subject_uid TEXT NOT NULL,
  book_id TEXT NOT NULL,
  bound BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, subject_namespace, subject_uid, book_id)
);

CREATE INDEX IF NOT EXISTS idx_soul_subject_book_lookup
  ON soul_subject_book (owner_id, subject_namespace, subject_uid);

ALTER TABLE soul_subject
  ADD COLUMN IF NOT EXISTS living_state JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE memory_hook
  ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}'::jsonb;
