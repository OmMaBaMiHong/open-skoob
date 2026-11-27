-- Production projects created from a template may keep a copied, immutable source
-- snapshot with the project so later template publication changes cannot rewrite it.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'production_project'::regclass
       AND conname = 'production_project_source_kind_check'
       AND pg_get_constraintdef(oid) LIKE '%template%'
  ) THEN
    ALTER TABLE production_project DROP CONSTRAINT IF EXISTS production_project_source_kind_check;
    ALTER TABLE production_project ADD CONSTRAINT production_project_source_kind_check
      CHECK (source_kind IN ('screenplay_episode','book','source','short','template'));
  END IF;
END $$;
