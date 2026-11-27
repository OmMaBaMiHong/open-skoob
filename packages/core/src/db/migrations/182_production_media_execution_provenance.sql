-- Keep existing originals and identities; expand the business purpose of project
-- media independently of image/audio/video encoding. No FK or copied media table.
ALTER TABLE production_media DROP CONSTRAINT IF EXISTS production_media_kind_check;
ALTER TABLE production_media ADD CONSTRAINT production_media_kind_check
  CHECK (kind IN ('scene','prop','shot','canvas','dialogue','composition'));
-- Existing owner/project/kind/page index covers the added library categories.
