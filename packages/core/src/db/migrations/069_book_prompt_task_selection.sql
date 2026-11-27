-- Temporary selections persist with one workflow step, without changing book defaults.
CREATE TABLE IF NOT EXISTS book_prompt_task_selection (
  book_id text NOT NULL,
  task_id text NOT NULL,
  refs jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, task_id)
);
