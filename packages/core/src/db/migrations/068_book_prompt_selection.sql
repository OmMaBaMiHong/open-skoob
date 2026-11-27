-- A book keeps its selected step templates and writing style across chapters and restarts.
CREATE TABLE IF NOT EXISTS book_prompt_selection (
  book_id text NOT NULL,
  slot text NOT NULL,
  selection jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, slot)
);
