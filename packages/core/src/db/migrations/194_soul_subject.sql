-- Soul owns the evolution/activation projection; original Agent and avatar identities remain authoritative.
CREATE TABLE IF NOT EXISTS soul_subject (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  subject_namespace TEXT NOT NULL CHECK (subject_namespace IN ('agent','user_assistant')),
  subject_uid TEXT NOT NULL,
  name TEXT NOT NULL,
  sequence_id TEXT NOT NULL,
  sequence_version INTEGER NOT NULL,
  evolution_stage SMALLINT CHECK (evolution_stage IN (1,2,3,4)),
  bot_status TEXT NOT NULL CHECK (bot_status IN ('candidate','ready')),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  configuration JSONB NOT NULL,
  memory_revision TEXT NOT NULL,
  memory_order BIGINT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id,subject_namespace,subject_uid),
  CHECK (NOT enabled OR (evolution_stage=4 AND bot_status='ready'))
);
CREATE INDEX IF NOT EXISTS soul_subject_selection_idx
  ON soul_subject(owner_id,evolution_stage,bot_status,enabled,id);
CREATE INDEX IF NOT EXISTS soul_subject_sequence_idx
  ON soul_subject(owner_id,sequence_id,sequence_version,id);
-- Completed Bot work uses the original run as its durable experience backlog, not another worker queue.
CREATE INDEX IF NOT EXISTS agent_run_soul_memory_pending_idx ON agent_run(id)
  WHERE status='succeeded' AND checkpoint ? 'soulBot'
    AND coalesce(checkpoint->>'soulExperienceState','pending') <> 'recorded';
