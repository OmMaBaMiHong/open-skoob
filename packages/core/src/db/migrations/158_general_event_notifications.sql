-- PostgreSQL delivers NOTIFY only after COMMIT. Payloads carry identity, never content.
CREATE OR REPLACE FUNCTION notify_general_session() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('skoob_general_events', json_build_object(
    'owner', NEW.owner_id, 'session', NEW.session_id,
    'kind', CASE WHEN TG_TABLE_NAME='agent_attachment' THEN 'attachment' ELSE 'event' END)::text);
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS general_public_event_notify ON agent_public_event;
CREATE TRIGGER general_public_event_notify AFTER INSERT ON agent_public_event FOR EACH ROW EXECUTE FUNCTION notify_general_session();
DROP TRIGGER IF EXISTS general_attachment_notify ON agent_attachment;
CREATE TRIGGER general_attachment_notify AFTER INSERT OR UPDATE ON agent_attachment FOR EACH ROW EXECUTE FUNCTION notify_general_session();
