-- Concepts remain in the existing vocabulary. Decisions are separate, scoped, auditable assets.
ALTER TABLE deconstruction_vocabulary ADD COLUMN IF NOT EXISTS is_symmetric boolean NOT NULL DEFAULT false;
ALTER TABLE deconstruction_vocabulary ADD COLUMN IF NOT EXISTS source_types text[] NOT NULL DEFAULT '{}';
ALTER TABLE deconstruction_vocabulary ADD COLUMN IF NOT EXISTS target_types text[] NOT NULL DEFAULT '{}';
UPDATE deconstruction_vocabulary SET is_symmetric=true
 WHERE kind='relation' AND source='builtin' AND name IN ('ALLIED_WITH','FRIEND_OF','HOSTILE_TO','KIN_OF','TRADES_WITH');

CREATE TABLE IF NOT EXISTS deconstruction_relation_resolution (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_key text NOT NULL,
  term text NOT NULL,
  sense text NOT NULL DEFAULT '',
  source_type text NOT NULL DEFAULT '',
  target_type text NOT NULL DEFAULT '',
  policy_version text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','resolved','rejected')),
  concept_id uuid REFERENCES deconstruction_vocabulary(id),
  concept_signature text,
  decision jsonb,
  lease_owner uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(scope_key,term,sense,source_type,target_type,policy_version),
  CHECK ((status='resolved' AND concept_id IS NOT NULL) OR (status<>'resolved' AND concept_id IS NULL))
);
CREATE INDEX IF NOT EXISTS deconstruction_relation_resolution_lookup
 ON deconstruction_relation_resolution(term,sense,source_type,target_type,policy_version,scope_key);
