-- Directory projections for completed productions. Existing workflow drafts remain drafts.
ALTER TABLE asset ADD COLUMN IF NOT EXISTS production_template_kind TEXT;
ALTER TABLE asset ADD COLUMN IF NOT EXISTS production_template_form TEXT;
ALTER TABLE asset ADD COLUMN IF NOT EXISTS production_template_series TEXT;
UPDATE asset SET production_template_kind='draft'
 WHERE type='production_workflow' AND production_template_kind IS NULL;

CREATE INDEX IF NOT EXISTS asset_production_template_directory_idx
 ON asset(production_template_kind,production_template_form,production_template_series,id DESC)
 WHERE type='production_workflow';
CREATE INDEX IF NOT EXISTS asset_version_production_template_idx
 ON asset_version(asset_id,version DESC)
 WHERE content->>'format'='skoob-production-template-v1';
