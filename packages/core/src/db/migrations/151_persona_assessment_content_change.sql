-- 幂等启动同步未改变正文时，不能撤销已有能力评定。
CREATE OR REPLACE FUNCTION invalidate_persona_method_assessment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE method_id text;
BEGIN
  IF TG_OP='UPDATE' AND NEW.asset_id=OLD.asset_id AND NEW.path=OLD.path
     AND NEW.content IS NOT DISTINCT FROM OLD.content THEN RETURN NULL; END IF;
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
