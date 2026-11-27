-- Orthogonal applicability metadata for the shared asset registry. Existing previews
-- do not imply text/image/video applicability; old media/workflow assets stay unclassified.
ALTER TABLE asset ADD COLUMN IF NOT EXISTS output_modalities TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE asset ADD COLUMN IF NOT EXISTS style_dimensions TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE asset ADD COLUMN IF NOT EXISTS theme_ids TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE asset ADD COLUMN IF NOT EXISTS visual_families TEXT[] NOT NULL DEFAULT '{}';

-- genre resources and the migrated brainstorm synopsis template are proven text methods.
-- This does not reclassify visual references, media presets, or production workflows.
UPDATE asset SET output_modalities=ARRAY['text']::text[]
 WHERE cardinality(output_modalities)=0
   AND (type='genre' OR (type='prompt_template' AND subtype='brainstorm-synopsis'));

CREATE INDEX IF NOT EXISTS asset_creative_style_directory_idx
 ON asset(visibility,review_status,id DESC)
 WHERE type='prompt_template' AND subtype='creative_style';
CREATE INDEX IF NOT EXISTS asset_creative_style_applicability_idx
 ON asset USING gin(creation_domains,output_modalities,style_dimensions)
 WHERE type='prompt_template' AND subtype='creative_style';
CREATE INDEX IF NOT EXISTS asset_version_creative_style_idx
 ON asset_version(asset_id,version DESC)
 WHERE content->>'format'='skoob.creative-style.v1';
