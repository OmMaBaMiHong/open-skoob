ALTER TABLE work_publication_reward ADD COLUMN IF NOT EXISTS receipt_code uuid NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX IF NOT EXISTS work_publication_reward_receipt ON work_publication_reward(receipt_code);
