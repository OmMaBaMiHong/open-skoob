-- A share slug belongs to a source. Keep existing token rows while allowing
-- a written book and a deconstruction to use the same slug independently.
ALTER TABLE decon_share_token
  DROP CONSTRAINT IF EXISTS decon_share_token_slug_key;

CREATE UNIQUE INDEX IF NOT EXISTS decon_share_token_source_slug_uidx
  ON decon_share_token (source, slug);
