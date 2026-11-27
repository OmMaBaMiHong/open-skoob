-- Personal organisation never removes the original from a project or canvas.
ALTER TABLE production_media ADD COLUMN IF NOT EXISTS library_favorite BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE production_media ADD COLUMN IF NOT EXISTS library_trashed_at TIMESTAMPTZ;
ALTER TABLE production_media ADD COLUMN IF NOT EXISTS library_collection_ids BIGINT[] NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS production_media_library_active_page ON production_media(owner_user_id,id DESC) WHERE library_trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS production_media_library_favorites_page ON production_media(owner_user_id,id DESC) WHERE library_favorite AND library_trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS production_media_library_trash_page ON production_media(owner_user_id,id DESC) WHERE library_trashed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS production_media_library_collections ON production_media USING GIN(library_collection_ids);

CREATE TABLE IF NOT EXISTS production_library_collection (
  id BIGSERIAL PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS production_library_collection_owner_page ON production_library_collection(owner_user_id,id DESC);

-- Explicit publication grants access to this video only, not its private project,
-- screenplay, prompt, character images, or other media in that project.
CREATE TABLE IF NOT EXISTS production_tv_publication (
  id BIGSERIAL PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  project_id BIGINT NOT NULL,
  media_id BIGINT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  author_name TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'published' CHECK(state IN ('published','withdrawn')),
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(owner_user_id,media_id)
);
CREATE INDEX IF NOT EXISTS production_tv_publication_public_page ON production_tv_publication(id DESC) WHERE state='published';
CREATE INDEX IF NOT EXISTS production_tv_publication_owner_page ON production_tv_publication(owner_user_id,id DESC);
