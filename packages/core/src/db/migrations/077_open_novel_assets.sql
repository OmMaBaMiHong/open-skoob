-- Forward-only schema changes. No historical books or assets are rewritten.
ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_kind_check;
ALTER TABLE agent
  ADD COLUMN IF NOT EXISTS profile_extra JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS field_states JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS source_asset_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS source_revision TEXT;
ALTER TABLE book_catalog DROP CONSTRAINT IF EXISTS book_catalog_ready_complete;
ALTER TABLE book_catalog ADD CONSTRAINT book_catalog_ready_complete CHECK (
  deconstruction_status <> 'ready' OR (
    graph_id IS NOT NULL AND (source_blob_key IS NOT NULL OR template_only) AND asset_id IS NOT NULL
  )
);
