-- Only a non-content ID fence survives permanent deletion. Stale workers cannot recreate the book.
CREATE TABLE IF NOT EXISTS book_deletion (
  id BIGSERIAL PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

