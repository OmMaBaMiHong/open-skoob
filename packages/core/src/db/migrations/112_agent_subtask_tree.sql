-- Existing task receipts remain the authority; recursion adds relationships, not another scheduler.
ALTER TABLE agent_subtasks ADD COLUMN IF NOT EXISTS parent_task_slug TEXT REFERENCES agent_subtasks(slug);
ALTER TABLE agent_subtasks ADD COLUMN IF NOT EXISTS root_task_slug TEXT;
ALTER TABLE agent_subtasks ADD COLUMN IF NOT EXISTS depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0);
UPDATE agent_subtasks SET root_task_slug=slug WHERE root_task_slug IS NULL;
ALTER TABLE agent_subtasks ALTER COLUMN root_task_slug SET NOT NULL;
CREATE INDEX IF NOT EXISTS agent_subtasks_tree ON agent_subtasks(owner_id,root_task_slug,status);
CREATE INDEX IF NOT EXISTS agent_subtasks_parent ON agent_subtasks(owner_id,parent_task_slug);

ALTER TABLE agent_root_budgets ADD COLUMN IF NOT EXISTS max_depth INTEGER NOT NULL DEFAULT 2 CHECK (max_depth > 0);
ALTER TABLE agent_root_budgets ADD COLUMN IF NOT EXISTS max_fanout INTEGER NOT NULL DEFAULT 4 CHECK (max_fanout > 0);
ALTER TABLE agent_root_budgets ADD COLUMN IF NOT EXISTS max_live_nodes INTEGER NOT NULL DEFAULT 12 CHECK (max_live_nodes > 0);
