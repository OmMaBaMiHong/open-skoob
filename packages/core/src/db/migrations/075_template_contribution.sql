-- Contributed templates contain derived assets, never an invented original manuscript.
ALTER TABLE book_catalog ADD COLUMN IF NOT EXISTS template_only BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE book_catalog DROP CONSTRAINT IF EXISTS book_catalog_ready_complete;
ALTER TABLE book_catalog ADD CONSTRAINT book_catalog_ready_complete CHECK (
  deconstruction_status <> 'ready' OR (
    graph_id IS NOT NULL AND (source_blob_key IS NOT NULL OR template_only)
    AND asset_id IS NOT NULL AND agent_count > 0
  )
);
