-- Only host-declared idempotent writes (for example, a persisted question keyed
-- by its logical call ID) can be replayed after their result receipt is lost.
ALTER TABLE agent_tool_call ADD COLUMN IF NOT EXISTS retry_safe boolean NOT NULL DEFAULT false;
