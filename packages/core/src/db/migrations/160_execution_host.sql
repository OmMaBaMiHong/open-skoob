-- Execution location is independent of the database location. Existing tasks
-- remain in the shared worker fleet; developer-created tasks name their host.
ALTER TABLE agent_run ADD COLUMN execution_host text NOT NULL DEFAULT 'shared';
ALTER TABLE agent_attachment ADD COLUMN execution_host text NOT NULL DEFAULT 'shared';
ALTER TABLE book_catalog ADD COLUMN execution_host text NOT NULL DEFAULT 'shared';
ALTER TABLE screenplay_project ADD COLUMN execution_host text NOT NULL DEFAULT 'shared';
ALTER TABLE agent_memory_jobs ADD COLUMN execution_host text NOT NULL DEFAULT 'shared';

ALTER TABLE agent_run ALTER COLUMN execution_host SET DEFAULT coalesce(nullif(current_setting('skoob.execution_host', true), ''), 'shared');
ALTER TABLE agent_attachment ALTER COLUMN execution_host SET DEFAULT coalesce(nullif(current_setting('skoob.execution_host', true), ''), 'shared');
ALTER TABLE book_catalog ALTER COLUMN execution_host SET DEFAULT coalesce(nullif(current_setting('skoob.execution_host', true), ''), 'shared');
ALTER TABLE screenplay_project ALTER COLUMN execution_host SET DEFAULT coalesce(nullif(current_setting('skoob.execution_host', true), ''), 'shared');
ALTER TABLE agent_memory_jobs ALTER COLUMN execution_host SET DEFAULT coalesce(nullif(current_setting('skoob.execution_host', true), ''), 'shared');

CREATE INDEX agent_run_execution_due ON agent_run(execution_host,status,available_at);
CREATE INDEX agent_attachment_execution_due ON agent_attachment(execution_host,status,created_at);
CREATE INDEX book_catalog_execution_due ON book_catalog(execution_host,deconstruction_status);
CREATE INDEX screenplay_project_execution_due ON screenplay_project(execution_host,id);
CREATE INDEX agent_memory_job_execution_due ON agent_memory_jobs(execution_host,status,created_at);

ALTER TABLE screenplay_version ADD COLUMN execution_host text NOT NULL DEFAULT 'shared';
ALTER TABLE screenplay_version ALTER COLUMN execution_host SET DEFAULT coalesce(nullif(current_setting('skoob.execution_host', true), ''), 'shared');
CREATE INDEX screenplay_version_execution_due ON screenplay_version(execution_host,graph_status,id);
ALTER TABLE book_gate_review ADD COLUMN execution_host text NOT NULL DEFAULT 'shared';
ALTER TABLE book_gate_review ALTER COLUMN execution_host SET DEFAULT coalesce(nullif(current_setting('skoob.execution_host', true), ''), 'shared');
CREATE INDEX book_gate_review_execution_due ON book_gate_review(execution_host,status,id);

ALTER TABLE book ADD COLUMN execution_host text NOT NULL DEFAULT 'shared';
ALTER TABLE book ALTER COLUMN execution_host SET DEFAULT coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared');
CREATE INDEX book_execution_host ON book(execution_host,id);
