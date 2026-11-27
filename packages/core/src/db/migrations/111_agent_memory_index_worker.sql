-- Persist the full scope on memory outbox rows so one worker can claim globally.
ALTER TABLE agent_memory_jobs ADD COLUMN IF NOT EXISTS scope JSONB;
ALTER TABLE agent_memory_jobs ADD COLUMN IF NOT EXISTS collection_key TEXT;

UPDATE agent_memory_jobs j SET scope=CASE
  WHEN j.kind='source_changed' THEN (
    SELECT s.scope FROM agent_memory_sources s
    WHERE s.owner_id=j.owner_id AND s.scope_key=j.scope_key AND s.source_ref=j.target_key
  )
  WHEN j.kind='memory_accepted' THEN (
    SELECT i.scope FROM agent_memory_items i
    WHERE i.owner_id=j.owner_id AND i.scope_key=j.scope_key AND i.logical_key=j.target_key
  )
  ELSE NULL
END
WHERE j.scope IS NULL;

CREATE TABLE IF NOT EXISTS agent_memory_index_scopes (
  owner_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  scope JSONB NOT NULL,
  collection_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,scope_key),
  CHECK (scope->>'ownerId'=owner_id)
);

INSERT INTO agent_memory_index_scopes(owner_id,scope_key,scope,collection_key)
SELECT scopes.owner_id,scopes.scope_key,scopes.scope,'skoob-memory-' || gen_random_uuid()::text
FROM (
  SELECT owner_id,scope_key,scope FROM agent_memory_sources
  UNION
  SELECT owner_id,scope_key,scope FROM agent_memory_items
  UNION
  SELECT owner_id,scope_key,scope FROM agent_memory_jobs
  WHERE scope IS NOT NULL AND kind<>'scope_purged'
) scopes
ON CONFLICT(owner_id,scope_key) DO NOTHING;

UPDATE agent_memory_jobs SET status='failed',last_error='MEMORY_JOB_SCOPE_BACKFILL_MISSING',
  lease_owner=NULL,lease_expires_at=NULL
WHERE scope IS NULL AND status IN ('queued','leased');

ALTER TABLE agent_memory_jobs DROP CONSTRAINT IF EXISTS agent_memory_jobs_kind_check;
ALTER TABLE agent_memory_jobs ADD CONSTRAINT agent_memory_jobs_kind_check
  CHECK (kind IN ('source_changed','memory_accepted','scope_purged'));
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='agent_memory_jobs_scope_owner_check'
    AND conrelid='agent_memory_jobs'::regclass) THEN
    ALTER TABLE agent_memory_jobs ADD CONSTRAINT agent_memory_jobs_scope_owner_check
      CHECK (scope IS NULL OR (jsonb_typeof(scope)='object' AND scope ? 'ownerId' AND scope ? 'domain'
        AND scope ? 'domainId' AND scope ? 'branchKey' AND scope->>'ownerId'=owner_id
        AND scope->>'domain' IN ('book','user','task')
        AND COALESCE(length(scope->>'domainId'),0)>0 AND COALESCE(length(scope->>'branchKey'),0)>0));
  END IF;
END $$;

ALTER TABLE agent_memory_jobs
  ADD COLUMN IF NOT EXISTS reserved_lease_epoch INTEGER,
  ADD COLUMN IF NOT EXISTS reserved_work_digest TEXT,
  ADD COLUMN IF NOT EXISTS reserved_collection_key TEXT,
  ADD COLUMN IF NOT EXISTS reserved_current BOOLEAN,
  ADD COLUMN IF NOT EXISTS reserved_revision TEXT,
  ADD COLUMN IF NOT EXISTS reserved_content_hash TEXT,
  ADD COLUMN IF NOT EXISTS reserved_compiler_version TEXT,
  ADD COLUMN IF NOT EXISTS reserved_projection_digest TEXT,
  ADD COLUMN IF NOT EXISTS reserved_chunk_ids JSONB,
  ADD COLUMN IF NOT EXISTS reserved_invalidated_revision_ids JSONB,
  ADD COLUMN IF NOT EXISTS applied_revision TEXT,
  ADD COLUMN IF NOT EXISTS projection_digest TEXT,
  ADD COLUMN IF NOT EXISTS projection_chunk_ids JSONB,
  ADD COLUMN IF NOT EXISTS applied_lease_epoch INTEGER,
  ADD COLUMN IF NOT EXISTS applied_receipt JSONB,
  ADD COLUMN IF NOT EXISTS applied_at TIMESTAMPTZ;

UPDATE agent_memory_jobs j SET collection_key=s.collection_key
FROM agent_memory_index_scopes s
WHERE j.collection_key IS NULL AND j.owner_id=s.owner_id AND j.scope_key=s.scope_key;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='agent_memory_jobs_scope_required_check'
    AND conrelid='agent_memory_jobs'::regclass) THEN
    ALTER TABLE agent_memory_jobs ADD CONSTRAINT agent_memory_jobs_scope_required_check
      CHECK (status NOT IN ('queued','leased') OR (scope IS NOT NULL AND collection_key IS NOT NULL));
  END IF;
END $$;

-- Legacy finishJob only confirmed the PG outbox row. It did not carry an
-- external index receipt, so make those rows eligible for the first real worker.
UPDATE agent_memory_jobs SET status='queued',retry_at=clock_timestamp(),lease_owner=NULL,
  lease_expires_at=NULL,last_error='MEMORY_INDEX_RECEIPT_MISSING'
WHERE status='applied' AND applied_lease_epoch IS NULL AND scope IS NOT NULL;

CREATE INDEX IF NOT EXISTS agent_memory_jobs_global_pending
  ON agent_memory_jobs(status,retry_at,created_at,id)
  WHERE status IN ('queued','leased') AND scope IS NOT NULL;

-- This stores only index receipts and stable IDs, never memory bodies or evidence.
CREATE TABLE IF NOT EXISTS agent_memory_index_projections (
  owner_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  collection_key TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  compiler_version TEXT NOT NULL,
  digest TEXT NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  chunk_ids JSONB NOT NULL CHECK (jsonb_typeof(chunk_ids)='array'),
  status TEXT NOT NULL CHECK (status IN ('reserved','indexed','invalidated')),
  lease_epoch INTEGER NOT NULL CHECK (lease_epoch > 0),
  applied_lease_epoch INTEGER,
  applied_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,scope_key,collection_key,revision_id,compiler_version),
  CHECK (status<>'indexed' OR (applied_lease_epoch=lease_epoch AND applied_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS agent_memory_index_projection_lookup
  ON agent_memory_index_projections(owner_id,scope_key,status,revision_id);
