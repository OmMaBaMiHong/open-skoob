-- Existing task IDs, lease fencing, business receipts and result recovery remain authoritative.
ALTER TABLE agent_subtasks ADD COLUMN IF NOT EXISTS context_packet JSONB;
ALTER TABLE agent_subtasks ADD COLUMN IF NOT EXISTS root_budget_id TEXT;
