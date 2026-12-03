-- Earlier installations of 216 renamed the working-copy table. Keep its OID,
-- rows, policies and grants. Upgrades from 213 already have the original name.
DO $$ BEGIN
  IF to_regclass(format('%I.omp_session_files', current_schema())) IS NULL
     AND to_regclass(format('%I.agent_delegation_session_files', current_schema())) IS NOT NULL THEN
    ALTER TABLE agent_delegation_session_files RENAME TO omp_session_files;
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO skoob_omp_session_storage', current_schema());
    GRANT SELECT, INSERT, UPDATE, DELETE ON omp_session_files TO skoob_omp_session_storage;
  END IF;
END $$;

-- If the previous 216 removed the WAL, only a database backup can restore its
-- historical rows. Restore the schema for readers without inventing receipts.
-- Pi owns transcript/task/document semantics; PG commits the native write batch atomically.
CREATE TABLE IF NOT EXISTS agent_durable_runtime (
  id BIGSERIAL PRIMARY KEY,
  scope TEXT NOT NULL UNIQUE,
  revision BIGINT NOT NULL DEFAULT 0,
  next_id BIGINT NOT NULL DEFAULT 2,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS agent_durable_commit (
  id BIGSERIAL PRIMARY KEY,
  runtime_id BIGINT NOT NULL REFERENCES agent_durable_runtime(id) ON DELETE CASCADE,
  seq BIGINT NOT NULL,
  writes TEXT NOT NULL,
  UNIQUE (runtime_id, seq)
);

-- Reconcile installations created by the original 214 while preserving their
-- unique lookup key, timestamps and JSON documents.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='agent_runtime_state'::regclass
                 AND attname='id' AND NOT attisdropped) THEN
    ALTER TABLE agent_runtime_state ADD COLUMN id BIGSERIAL;
    ALTER TABLE agent_runtime_state DROP CONSTRAINT agent_runtime_state_pkey,
      ADD PRIMARY KEY (id), ADD UNIQUE (scope);
  END IF;
END $$;
