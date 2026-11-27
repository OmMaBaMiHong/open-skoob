ALTER TABLE library_work_template ADD COLUMN IF NOT EXISTS locked_at timestamptz;

CREATE TABLE IF NOT EXISTS work_publication_reward (
  id bigserial PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('long','short','screenplay','deconstruction')),
  publication_id bigint NOT NULL,
  owner_user_id text NOT NULL,
  amount_yuan smallint NOT NULL CHECK (amount_yuan > 0),
  gateway_origin text,
  credit_amount numeric(14,2),
  paid_at timestamptz,
  UNIQUE (kind, publication_id)
);
