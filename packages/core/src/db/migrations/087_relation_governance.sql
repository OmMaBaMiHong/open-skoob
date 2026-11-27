-- Preserve exact pre-governance rows for a reviewed rollback; never delete observations.
CREATE TABLE IF NOT EXISTS deconstruction_vocabulary_governance_backup (
  migration text NOT NULL,
  vocabulary_id uuid NOT NULL,
  row_snapshot jsonb NOT NULL,
  saved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (migration, vocabulary_id)
);
INSERT INTO deconstruction_vocabulary_governance_backup (migration,vocabulary_id,row_snapshot)
 SELECT '087',id,to_jsonb(v) FROM deconstruction_vocabulary v
 WHERE kind='relation' AND ((source='discovered' AND status='active') OR (name='ALLIED_WITH' AND source='builtin'))
 ON CONFLICT DO NOTHING;

-- Automatically discovered relation terms were previously activated without review.
-- Keep every row and require the new pre-projection cleanup to confirm its meaning.
UPDATE deconstruction_vocabulary SET status='raw',updated_at=now()
 WHERE kind='relation' AND source='discovered' AND status='active';

-- Helping/healing/friendship do not establish an alliance. The matching seed change
-- adds their independent concepts; here only correct the old alliance aliases.
UPDATE deconstruction_vocabulary
 SET lexicon=ARRAY['结盟','同盟','盟友','联盟','ally','allied'],updated_at=now()
 WHERE kind='relation' AND name='ALLIED_WITH' AND source='builtin';
