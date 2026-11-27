-- Explicit empty-canvas source. It is a source-kind marker, not a screenplay/book identity.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'production_project'::regclass
       AND conname = 'production_project_source_kind_check'
       AND pg_get_constraintdef(oid) LIKE '%blank%'
  ) THEN
    ALTER TABLE production_project DROP CONSTRAINT IF EXISTS production_project_source_kind_check;
    ALTER TABLE production_project ADD CONSTRAINT production_project_source_kind_check
      CHECK (source_kind IN ('screenplay_episode','book','source','short','template','blank'));
  END IF;
END $$;
