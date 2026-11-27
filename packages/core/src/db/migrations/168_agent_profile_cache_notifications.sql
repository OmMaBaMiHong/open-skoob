-- Transactional wakeups for book-scoped read caches. No profile contents leave PostgreSQL.
CREATE OR REPLACE FUNCTION skoob_notify_agent_profile_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item jsonb; profile_uid text; profile_origin text;
BEGIN
  IF TG_TABLE_NAME='agent' THEN
    FOR item IN SELECT value FROM jsonb_array_elements(
      CASE WHEN TG_OP='INSERT' THEN jsonb_build_array(to_jsonb(NEW))
           WHEN TG_OP='DELETE' THEN jsonb_build_array(to_jsonb(OLD))
           ELSE jsonb_build_array(to_jsonb(OLD),to_jsonb(NEW)) END)
    LOOP
      profile_origin:=item->>'origin';
      PERFORM pg_notify('skoob_agent_profile_changes',json_build_object(
        'schema',TG_TABLE_SCHEMA,'uid',item->>'uid','bookId',CASE WHEN profile_origin LIKE 'book:%' THEN substring(profile_origin from 6) END,'projection','pg')::text);
    END LOOP;
  ELSE
    FOR item IN SELECT value FROM jsonb_array_elements(
      CASE WHEN TG_OP='INSERT' THEN jsonb_build_array(to_jsonb(NEW))
           WHEN TG_OP='DELETE' THEN jsonb_build_array(to_jsonb(OLD))
           ELSE jsonb_build_array(to_jsonb(OLD),to_jsonb(NEW)) END)
    LOOP
      EXECUTE format('SELECT uid FROM %I.agent WHERE id=$1',TG_TABLE_SCHEMA)
        INTO profile_uid USING (item->>'agent_id')::bigint;
      PERFORM pg_notify('skoob_agent_profile_changes',json_build_object(
        'schema',TG_TABLE_SCHEMA,'uid',profile_uid,'bookId',item->>'book_id','projection','pg')::text);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS agent_profile_cache_change ON agent;
CREATE TRIGGER agent_profile_cache_change AFTER INSERT OR UPDATE OR DELETE ON agent
  FOR EACH ROW EXECUTE FUNCTION skoob_notify_agent_profile_change();
DROP TRIGGER IF EXISTS agent_binding_cache_change ON agent_book;
CREATE TRIGGER agent_binding_cache_change AFTER INSERT OR UPDATE OR DELETE ON agent_book
  FOR EACH ROW EXECUTE FUNCTION skoob_notify_agent_profile_change();
