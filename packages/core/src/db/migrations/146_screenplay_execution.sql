ALTER TABLE screenplay_project ADD COLUMN workflow_id text;
ALTER TABLE screenplay_project ADD COLUMN execution_key text;
ALTER TABLE screenplay_project ADD COLUMN execution_sha256 text;
ALTER TABLE screenplay_project ADD COLUMN execution_request_hash text;
ALTER TABLE screenplay_project ADD COLUMN execution_started_at timestamptz;
ALTER TABLE screenplay_project ADD CONSTRAINT screenplay_execution_binding CHECK (
  (workflow_id IS NULL AND execution_key IS NULL AND execution_sha256 IS NULL AND execution_request_hash IS NULL)
  OR (workflow_id IS NOT NULL AND execution_key IS NOT NULL AND execution_sha256 IS NOT NULL AND execution_request_hash IS NOT NULL AND execution_sha256 ~ '^[a-f0-9]{64}$' AND execution_request_hash ~ '^[a-f0-9]{64}$')
);
CREATE UNIQUE INDEX screenplay_project_workflow ON screenplay_project(workflow_id) WHERE workflow_id IS NOT NULL;
CREATE INDEX screenplay_project_execution_unstarted ON screenplay_project(id) WHERE workflow_id IS NOT NULL AND execution_started_at IS NULL;
ALTER TABLE screenplay_version ADD COLUMN generation_key text;
CREATE UNIQUE INDEX screenplay_version_generation ON screenplay_version(project_id,generation_key) WHERE generation_key IS NOT NULL;
