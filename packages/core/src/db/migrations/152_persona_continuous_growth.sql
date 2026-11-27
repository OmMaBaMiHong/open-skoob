-- 日常资料/方法更新触发复核，不清零已经具备的能力。
CREATE OR REPLACE FUNCTION invalidate_persona_method_assessment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE method_id text;
BEGIN
  IF TG_OP='UPDATE' AND NEW.asset_id=OLD.asset_id AND NEW.path=OLD.path
     AND NEW.content IS NOT DISTINCT FROM OLD.content THEN RETURN NULL; END IF;
  method_id := COALESCE(NEW.asset_id,OLD.asset_id)::text;
  UPDATE agent_catalog SET audit_report=jsonb_set(audit_report,'{capabilityAssessment,needsReview}','true')
    WHERE skill_asset_ids ? method_id AND audit_report ? 'capabilityAssessment';
  UPDATE agent SET profile_extra=jsonb_set(profile_extra,'{capabilityAssessment,needsReview}','true')
    WHERE profile_extra->'skillAssetIds' ? method_id AND profile_extra ? 'capabilityAssessment';
  UPDATE user_assistant SET profile_extra=jsonb_set(profile_extra,'{capabilityAssessment,needsReview}','true')
    WHERE profile_extra->'skillAssetIds' ? method_id AND profile_extra ? 'capabilityAssessment';
  RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION unavailable_persona_method_assessment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.type <> 'skill' THEN RETURN NULL; END IF;
  UPDATE agent_catalog SET evolution_stage=1,audit_report=jsonb_set(audit_report,'{capabilityAssessment,unavailable}','true')
    WHERE skill_asset_ids ? OLD.id::text AND audit_report ? 'capabilityAssessment';
  UPDATE agent SET profile_extra=jsonb_set(profile_extra,'{capabilityAssessment,unavailable}','true')
    WHERE profile_extra->'skillAssetIds' ? OLD.id::text AND profile_extra ? 'capabilityAssessment';
  UPDATE user_assistant SET profile_extra=jsonb_set(profile_extra,'{capabilityAssessment,unavailable}','true')
    WHERE profile_extra->'skillAssetIds' ? OLD.id::text AND profile_extra ? 'capabilityAssessment';
  RETURN NULL;
END $$;
CREATE TRIGGER persona_method_removed AFTER DELETE ON asset FOR EACH ROW EXECUTE FUNCTION unavailable_persona_method_assessment();
