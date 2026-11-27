-- General conversations have explicit ownership and independent public event cursors.
ALTER TABLE agent_session ADD COLUMN IF NOT EXISTS client_request_id text;
ALTER TABLE agent_session ADD COLUMN IF NOT EXISTS general_contract_version integer;
ALTER TABLE agent_session ADD COLUMN IF NOT EXISTS public_event_seq bigint NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS agent_session_general_request
  ON agent_session(owner_user_id, client_request_id) WHERE client_request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS agent_attachment (
  id text PRIMARY KEY, owner_id text NOT NULL, session_id text NOT NULL,
  client_upload_id text NOT NULL, filename text NOT NULL, mime_type text NOT NULL,
  byte_length bigint NOT NULL CHECK(byte_length >= 0), storage_key text,
  sha256 text, revision integer NOT NULL DEFAULT 1 CHECK(revision > 0),
  status text NOT NULL CHECK(status IN ('uploading','stored','parsing','ready','failed')),
  metadata jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(owner_id,session_id,client_upload_id)
);
CREATE INDEX IF NOT EXISTS agent_attachment_session ON agent_attachment(owner_id,session_id,created_at);
CREATE TABLE IF NOT EXISTS agent_attachment_segment (
  attachment_id text NOT NULL, revision integer NOT NULL, ordinal integer NOT NULL,
  span jsonb NOT NULL, text_key text NOT NULL, metadata jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY(attachment_id,revision,ordinal)
);

CREATE TABLE IF NOT EXISTS agent_input (
  id text PRIMARY KEY, owner_id text NOT NULL, session_id text NOT NULL,
  message_id text NOT NULL, run_id text NOT NULL, request_hash text NOT NULL,
  payload jsonb NOT NULL, state text NOT NULL CHECK(state IN ('pending','applied','cancelled')),
  applied_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_id,session_id,message_id)
);
CREATE INDEX IF NOT EXISTS agent_input_inbox ON agent_input(run_id,created_at) WHERE state='pending';
CREATE TABLE IF NOT EXISTS agent_run (
  id text PRIMARY KEY, owner_id text NOT NULL, session_id text NOT NULL,
  input_id text NOT NULL, parent_run_id text,
  status text NOT NULL CHECK(status IN ('queued','waiting_resources','running','waiting_user',
    'waiting_external','cancelling','succeeded','failed','cancelled','interrupted')),
  checkpoint jsonb NOT NULL DEFAULT '{}', revision bigint NOT NULL DEFAULT 1,
  lease_owner text, lease_epoch bigint NOT NULL DEFAULT 0, lease_until timestamptz,
  cancel_requested boolean NOT NULL DEFAULT false, summary text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_run_queue ON agent_run(status,created_at);
CREATE INDEX IF NOT EXISTS agent_run_session ON agent_run(owner_id,session_id,created_at);
CREATE UNIQUE INDEX IF NOT EXISTS agent_run_single_active ON agent_run(session_id)
  WHERE status IN ('running','cancelling');
CREATE TABLE IF NOT EXISTS agent_tool_call (
  id text PRIMARY KEY, run_id text NOT NULL, logical_step_key text NOT NULL,
  tool text NOT NULL, input_hash text NOT NULL, input jsonb NOT NULL,
  side_effect boolean NOT NULL,
  status text NOT NULL CHECK(status IN ('prepared','executing','succeeded','failed','cancelled','unknown')),
  receipt jsonb, external_id text, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(run_id,logical_step_key)
);
CREATE TABLE IF NOT EXISTS agent_public_event (
  event_id text PRIMARY KEY, owner_id text NOT NULL, session_id text NOT NULL,
  run_id text NOT NULL, seq bigint NOT NULL, type text NOT NULL,
  payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(session_id,seq)
);
CREATE INDEX IF NOT EXISTS agent_public_event_replay ON agent_public_event(owner_id,session_id,seq);
CREATE TABLE IF NOT EXISTS agent_artifact (
  id text NOT NULL, owner_id text NOT NULL, session_id text NOT NULL, run_id text NOT NULL,
  revision integer NOT NULL CHECK(revision > 0),
  kind text NOT NULL CHECK(kind IN ('report','image','code','file','skill')),
  title text NOT NULL, storage_ref jsonb NOT NULL, source_refs jsonb NOT NULL DEFAULT '[]',
  metadata jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(id,revision)
);
CREATE INDEX IF NOT EXISTS agent_artifact_session ON agent_artifact(owner_id,session_id,created_at);
CREATE TABLE IF NOT EXISTS agent_workspace (
  id text PRIMARY KEY, owner_id text NOT NULL, session_id text NOT NULL,
  revision integer NOT NULL DEFAULT 1, manifest_ref jsonb NOT NULL DEFAULT '{}',
  runner_id text, status text NOT NULL CHECK(status IN ('creating','ready','running','failed')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
