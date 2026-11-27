-- Rebuildable chapter/role projections: source saves never wait for these workers.
CREATE TABLE IF NOT EXISTS book_content_projections (
  book_id TEXT NOT NULL,
  target TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  attempted_version TEXT,
  success_version TEXT,
  body_sha TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','succeeded','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  attempted_at TIMESTAMPTZ,
  succeeded_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  last_error TEXT,
  retry_at TIMESTAMPTZ,
  PRIMARY KEY (book_id, target)
);
