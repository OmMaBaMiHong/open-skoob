ALTER TABLE screenplay_project ADD COLUMN configuration_revision integer NOT NULL DEFAULT 1;
ALTER TABLE screenplay_project ADD COLUMN pending_configuration jsonb;
CREATE INDEX screenplay_project_configuration_pending ON screenplay_project(id) WHERE pending_configuration IS NOT NULL;

CREATE TABLE screenplay_configuration (
  id bigserial PRIMARY KEY,
  project_id bigint NOT NULL REFERENCES screenplay_project(id),
  owner_user_id text NOT NULL,
  revision integer NOT NULL,
  client_request_id text,
  request_hash text,
  snapshot_key text NOT NULL,
  snapshot_sha256 text NOT NULL,
  workflow_id text,
  execution_key text,
  execution_sha256 text,
  settings jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(project_id,revision),
  UNIQUE(owner_user_id,project_id,client_request_id)
);
CREATE INDEX screenplay_configuration_owner_project ON screenplay_configuration(owner_user_id,project_id,revision DESC);
INSERT INTO screenplay_configuration(project_id,owner_user_id,revision,snapshot_key,snapshot_sha256,workflow_id,execution_key,execution_sha256)
SELECT id,owner_user_id,1,snapshot_key,snapshot_sha256,workflow_id,execution_key,execution_sha256 FROM screenplay_project;

ALTER TABLE screenplay_version ADD COLUMN snapshot_key text;
ALTER TABLE screenplay_version ADD COLUMN snapshot_sha256 text;
UPDATE screenplay_version v SET snapshot_key=p.snapshot_key,snapshot_sha256=p.snapshot_sha256 FROM screenplay_project p WHERE p.id=v.project_id;
-- Legacy writers omit these columns. Keep rollback writes bound to the project
-- snapshot rather than failing an otherwise valid save after this migration.
CREATE FUNCTION screenplay_fill_version_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.snapshot_key IS NULL OR NEW.snapshot_sha256 IS NULL THEN
    SELECT p.snapshot_key,p.snapshot_sha256 INTO NEW.snapshot_key,NEW.snapshot_sha256
      FROM screenplay_project p WHERE p.id=NEW.project_id AND p.owner_user_id=NEW.owner_user_id;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER screenplay_version_snapshot BEFORE INSERT ON screenplay_version
  FOR EACH ROW EXECUTE FUNCTION screenplay_fill_version_snapshot();
ALTER TABLE screenplay_version ALTER COLUMN snapshot_key SET NOT NULL;
ALTER TABLE screenplay_version ALTER COLUMN snapshot_sha256 SET NOT NULL;
