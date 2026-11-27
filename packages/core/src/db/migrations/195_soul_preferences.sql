-- One personal workspace's choice of service Bot. Enabled membership remains on the original soul rows.
CREATE TABLE IF NOT EXISTS soul_preferences (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL UNIQUE,
  default_subject_id BIGINT REFERENCES soul_subject(id) ON DELETE SET NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
