-- Request lineage and safe transport facts; financial records remain unchanged.
ALTER TABLE llm_call_log ADD COLUMN IF NOT EXISTS diagnostics jsonb;
