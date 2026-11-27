-- Immutable author-session checkpoints and lease-fenced OMP working files.
-- The migration principal must be able to create/alter a cluster role and grant
-- membership to itself. This fails closed when those database privileges are absent.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='skoob_omp_session_storage') THEN
    CREATE ROLE skoob_omp_session_storage NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  ELSE
    ALTER ROLE skoob_omp_session_storage NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;
GRANT skoob_omp_session_storage TO CURRENT_USER;

CREATE TABLE IF NOT EXISTS agent_memory_session_logicals (
  owner_id TEXT NOT NULL,
  logical_session_id TEXT NOT NULL,
  book_id TEXT,
  next_epoch BIGINT NOT NULL DEFAULT 0 CHECK (next_epoch >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,logical_session_id)
);

CREATE TABLE IF NOT EXISTS agent_memory_session_bindings (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  logical_session_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES agent_subtasks(slug) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  lease_epoch INTEGER NOT NULL CHECK (lease_epoch > 0),
  lease_owner TEXT NOT NULL,
  epoch BIGINT NOT NULL CHECK (epoch > 0),
  path TEXT NOT NULL UNIQUE,
  packet_digest TEXT NOT NULL CHECK (packet_digest ~ '^[a-f0-9]{64}$'),
  input_digest TEXT NOT NULL CHECK (input_digest ~ '^[a-f0-9]{64}$'),
  model_binding_id TEXT NOT NULL,
  restored_checkpoint_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  released_at TIMESTAMPTZ,
  UNIQUE(owner_id,logical_session_id,task_id,attempt,lease_epoch),
  FOREIGN KEY(owner_id,logical_session_id)
    REFERENCES agent_memory_session_logicals(owner_id,logical_session_id) ON DELETE CASCADE,
  CHECK (path = '/skoob-sessions/' || logical_session_id || '/' || id || '-' || epoch || '.jsonl')
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_memory_session_one_writer
  ON agent_memory_session_bindings(owner_id,logical_session_id) WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS agent_memory_session_checkpoints (
  reference TEXT PRIMARY KEY CHECK (reference ~ '^omp-pg:[a-f0-9-]{36}$'),
  owner_id TEXT NOT NULL,
  logical_session_id TEXT NOT NULL,
  binding_id TEXT NOT NULL UNIQUE REFERENCES agent_memory_session_bindings(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES agent_subtasks(slug) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  input_digest TEXT NOT NULL CHECK (input_digest ~ '^[a-f0-9]{64}$'),
  packet_digest TEXT NOT NULL CHECK (packet_digest ~ '^[a-f0-9]{64}$'),
  model_binding_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  leaf_id TEXT,
  title TEXT,
  title_source TEXT,
  title_updated_at TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(owner_id,logical_session_id)
    REFERENCES agent_memory_session_logicals(owner_id,logical_session_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS agent_memory_session_checkpoint_lookup
  ON agent_memory_session_checkpoints(owner_id,logical_session_id,model_binding_id,created_at DESC);

CREATE OR REPLACE FUNCTION reject_agent_memory_session_checkpoint_update() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN
  RAISE EXCEPTION 'SESSION_CHECKPOINT_IMMUTABLE';
END $$;
DROP TRIGGER IF EXISTS agent_memory_session_checkpoint_immutable ON agent_memory_session_checkpoints;
CREATE TRIGGER agent_memory_session_checkpoint_immutable
  BEFORE UPDATE ON agent_memory_session_checkpoints
  FOR EACH ROW EXECUTE FUNCTION reject_agent_memory_session_checkpoint_update();

-- Keep all native SQL backend column names and types intact. Scope columns are
-- populated only from transaction-local settings installed by the Node host.
CREATE TABLE IF NOT EXISTS omp_session_files (
  path TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  mtime_ms BIGINT NOT NULL,
  title TEXT,
  title_source TEXT,
  title_updated_at TEXT,
  owner_id TEXT NOT NULL DEFAULT current_setting('skoob.owner_id',true),
  binding_id TEXT NOT NULL DEFAULT current_setting('skoob.binding_id',true)
    REFERENCES agent_memory_session_bindings(id) ON DELETE CASCADE,
  epoch BIGINT NOT NULL DEFAULT nullif(current_setting('skoob.epoch',true),'')::BIGINT
);
CREATE INDEX IF NOT EXISTS omp_session_files_binding ON omp_session_files(owner_id,binding_id,epoch);

ALTER TABLE omp_session_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE omp_session_files FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS omp_session_files_binding_scope ON omp_session_files;
CREATE POLICY omp_session_files_binding_scope ON omp_session_files
  USING (
    owner_id = current_setting('skoob.owner_id',true)
    AND binding_id = current_setting('skoob.binding_id',true)
    AND epoch = nullif(current_setting('skoob.epoch',true),'')::BIGINT
    AND path IN (current_setting('skoob.primary_path',true),current_setting('skoob.backup_path',true))
  )
  WITH CHECK (
    owner_id = current_setting('skoob.owner_id',true)
    AND binding_id = current_setting('skoob.binding_id',true)
    AND epoch = nullif(current_setting('skoob.epoch',true),'')::BIGINT
    AND path IN (current_setting('skoob.primary_path',true),current_setting('skoob.backup_path',true))
  );

DO $$ BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO skoob_omp_session_storage', current_schema());
END $$;
GRANT SELECT,INSERT,UPDATE,DELETE ON omp_session_files TO skoob_omp_session_storage;
