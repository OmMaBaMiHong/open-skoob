-- Voice templates have their own asset identity, sharing existing media originals and versions.
ALTER TABLE asset DROP CONSTRAINT IF EXISTS asset_type_check;
ALTER TABLE asset ADD CONSTRAINT asset_type_check
  CHECK (type IN ('book','genre','agent','setting','team','author','skill','prompt_template','strategy','production_workflow','voice_template'));
CREATE INDEX IF NOT EXISTS asset_voice_template_owner_idx ON asset(creator_user_id,id DESC) WHERE type='voice_template';
CREATE INDEX IF NOT EXISTS asset_voice_template_public_idx ON asset(id DESC) WHERE type='voice_template' AND visibility='public' AND review_status='approved';
CREATE INDEX IF NOT EXISTS asset_voice_template_facets_idx ON asset USING gin(creation_domains,application_scenes,tags) WHERE type='voice_template';
