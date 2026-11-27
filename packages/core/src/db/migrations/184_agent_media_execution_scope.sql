-- Reuse the existing non-video business task facts for same-Agent gallery jobs.
-- A gallery request belongs to the original numeric Agent, never a fake project.
ALTER TABLE production_execution_task ALTER COLUMN project_id DROP NOT NULL;
ALTER TABLE production_execution_task ADD COLUMN IF NOT EXISTS agent_id BIGINT;
ALTER TABLE production_execution_task ADD CONSTRAINT production_execution_target_scope
  CHECK ((project_id IS NOT NULL AND agent_id IS NULL) OR (project_id IS NULL AND agent_id IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS production_execution_agent_request
  ON production_execution_task(owner_user_id,agent_id,client_request_id) WHERE agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS production_execution_agent_page
  ON production_execution_task(owner_user_id,agent_id,id DESC) WHERE agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_media_agent_original
  ON agent_media(agent_id,object_key) WHERE object_key IS NOT NULL;
