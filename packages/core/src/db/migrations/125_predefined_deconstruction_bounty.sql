-- Fixed ¥5 activity: only the original platform book placeholders, never user uploads.
-- Link existing platform assets to their preset catalog records; do not create duplicate books.
UPDATE book_catalog bc SET asset_id=a.id FROM asset a
WHERE bc.deconstruction_status='preset' AND bc.deconstructed_by IS NULL AND bc.asset_id IS NULL
  AND a.type='book' AND a.slug=bc.slug AND a.title=bc.title AND a.author=bc.author
  AND (a.creator_user_id IS NULL OR a.creator_user_id='system') AND a.visibility='public' AND a.blob_key IS NULL;

CREATE TABLE predefined_book_bounty (
  asset_id BIGINT PRIMARY KEY REFERENCES asset(id),
  winner_source_id TEXT UNIQUE,
  winner_user_id TEXT,
  claimed_at TIMESTAMPTZ,
  redeem_code TEXT UNIQUE,
  gateway_origin TEXT,
  credit_amount NUMERIC(20,8) CHECK (credit_amount > 0),
  paid_at TIMESTAMPTZ,
  last_error TEXT,
  CHECK ((winner_source_id IS NULL) = (winner_user_id IS NULL)),
  CHECK ((winner_source_id IS NULL) = (redeem_code IS NULL))
);
INSERT INTO predefined_book_bounty(asset_id)
SELECT a.id FROM asset a JOIN book_catalog bc ON bc.asset_id=a.id
WHERE a.type='book' AND (a.creator_user_id IS NULL OR a.creator_user_id='system')
  AND a.visibility='public' AND a.blob_key IS NULL
  AND bc.deconstruction_status='preset' AND bc.deconstructed_by IS NULL;

CREATE TABLE predefined_book_verification (
  -- Keep payout evidence when a user purges their private source copy.
  source_id TEXT PRIMARY KEY,
  asset_id BIGINT NOT NULL REFERENCES predefined_book_bounty(asset_id),
  user_id TEXT NOT NULL,
  source_sha256 TEXT NOT NULL CHECK (source_sha256 ~ '^[a-f0-9]{64}$'),
  chapter_count INTEGER NOT NULL CHECK (chapter_count > 0),
  evidence JSONB NOT NULL,
  verified_at TIMESTAMPTZ
);
