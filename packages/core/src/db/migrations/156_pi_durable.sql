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
