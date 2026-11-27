-- Keep execution ownership outside config: ordinary config saves cannot undo a handoff.
ALTER TABLE book ADD COLUMN IF NOT EXISTS execution_transfer JSONB;
CREATE UNIQUE INDEX IF NOT EXISTS book_execution_transfer_origin
  ON book(owner_user_id, (execution_transfer->>'origin'), (execution_transfer->>'bookId'))
  WHERE execution_transfer->>'direction'='incoming';

CREATE INDEX IF NOT EXISTS book_client_sync_source ON book(owner_user_id, (config->'clientSync'->>'localBookId')) WHERE config ? 'clientSync';
ALTER TABLE book ADD COLUMN IF NOT EXISTS cloud_sync_pending JSONB;
CREATE INDEX IF NOT EXISTS book_cloud_sync_pending ON book(id) WHERE cloud_sync_pending IS NOT NULL;

-- Stable cross-device identity; local numeric fact IDs remain database-owned.
ALTER TABLE memory_fact ADD COLUMN IF NOT EXISTS sync_key UUID NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX IF NOT EXISTS memory_fact_sync_key ON memory_fact(sync_key);
