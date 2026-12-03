CREATE TABLE IF NOT EXISTS cloud_mother_install (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_user_id text NOT NULL,
  cloud_origin text NOT NULL,
  cloud_slug text NOT NULL,
  cloud_skill_id text NOT NULL,
  index_revision text NOT NULL,
  local_slug text NOT NULL UNIQUE,
  local_skill_id text NOT NULL,
  UNIQUE (owner_user_id, cloud_origin, cloud_slug)
);
