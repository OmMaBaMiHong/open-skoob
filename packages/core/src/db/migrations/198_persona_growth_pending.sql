-- Reuse completed expert runs as the durable evidence backlog for automatic promotion.
CREATE INDEX IF NOT EXISTS agent_run_persona_growth_pending_idx ON agent_run(id)
  WHERE status='succeeded' AND checkpoint->>'personaGrowthState'='pending';
