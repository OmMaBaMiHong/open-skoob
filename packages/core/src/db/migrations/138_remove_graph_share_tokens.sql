-- Retire only graph-specific grants; existing book/deconstruction links keep their tokens.
DELETE FROM decon_share_token WHERE source IN ('graph-book','graph-deconstruction');
DROP INDEX IF EXISTS decon_share_token_graph_creator_uidx;
DROP INDEX IF EXISTS decon_share_token_source_slug_uidx;
CREATE UNIQUE INDEX decon_share_token_source_slug_uidx ON decon_share_token (source, slug);
ALTER TABLE decon_share_token
  DROP COLUMN IF EXISTS graph_id,
  DROP COLUMN IF EXISTS source_owner_id,
  DROP COLUMN IF EXISTS expires_at,
  DROP COLUMN IF EXISTS revoked_at;
