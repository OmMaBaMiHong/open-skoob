CREATE INDEX IF NOT EXISTS idx_tianwang_source_owner_original
  ON tianwang_source(owner_user_id, original_sha256) WHERE owner_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_predefined_verification_user_book
  ON predefined_book_verification(asset_id, user_id) WHERE verified_at IS NOT NULL;
