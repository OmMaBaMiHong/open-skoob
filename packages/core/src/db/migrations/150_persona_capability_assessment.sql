-- 方法变更使旧评定失效；保留报告以便回查，不凭经历条数晋级。
CREATE INDEX IF NOT EXISTS agent_skill_bindings_idx ON agent USING gin ((profile_extra->'skillAssetIds'));
CREATE INDEX IF NOT EXISTS user_assistant_skill_bindings_idx ON user_assistant USING gin ((profile_extra->'skillAssetIds'));
CREATE INDEX IF NOT EXISTS agent_catalog_skill_bindings_idx ON agent_catalog USING gin (skill_asset_ids);
CREATE OR REPLACE FUNCTION invalidate_persona_method_assessment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE method_id text;
BEGIN
  method_id := COALESCE(NEW.asset_id,OLD.asset_id)::text;
  UPDATE agent_catalog SET evolution_stage=CASE WHEN evolution_stage IS NULL THEN NULL ELSE 1 END,
    audit_report=jsonb_set(audit_report,'{capabilityAssessment,stale}','true')
    WHERE skill_asset_ids ? method_id AND audit_report ? 'capabilityAssessment';
  UPDATE agent SET profile_extra=jsonb_set(profile_extra,'{capabilityAssessment,stale}','true')
    WHERE profile_extra->'skillAssetIds' ? method_id AND profile_extra ? 'capabilityAssessment';
  UPDATE user_assistant SET profile_extra=jsonb_set(profile_extra,'{capabilityAssessment,stale}','true')
    WHERE profile_extra->'skillAssetIds' ? method_id AND profile_extra ? 'capabilityAssessment';
  RETURN NULL;
END $$;
CREATE TRIGGER persona_method_content_changed AFTER INSERT OR UPDATE OR DELETE ON asset_content
FOR EACH ROW EXECUTE FUNCTION invalidate_persona_method_assessment();
