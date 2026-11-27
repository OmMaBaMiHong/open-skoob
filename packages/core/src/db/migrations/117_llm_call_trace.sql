-- Additive observation fields. Historical physical IDs/attempt/stage remain unknown.
ALTER TABLE llm_call_log ADD COLUMN IF NOT EXISTS call_id uuid;
ALTER TABLE llm_call_log ADD COLUMN IF NOT EXISTS attempt integer;
ALTER TABLE llm_call_log ADD COLUMN IF NOT EXISTS stage text;
