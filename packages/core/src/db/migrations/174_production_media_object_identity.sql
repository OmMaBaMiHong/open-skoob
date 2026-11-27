-- Retrying registration of an already stored original must reuse its media identity.
CREATE UNIQUE INDEX IF NOT EXISTS production_media_owner_project_object_identity
  ON production_media(owner_user_id, project_id, object_key);
