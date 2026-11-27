-- Durable execution refers to an immutable encrypted version, never a copied plaintext key.
-- Replacing the active service key preserves these old execution references. Revocation
-- and expiry are still checked against the original credential record at resolution.
CREATE TABLE IF NOT EXISTS user_credential_reference (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  credential_id BIGINT NOT NULL,
  service_key TEXT NOT NULL,
  cipher_revision TEXT NOT NULL,
  api_key_cipher BYTEA NOT NULL,
  source_updated_at TIMESTAMPTZ NOT NULL,
  source_expires_at TIMESTAMPTZ,
  upstream_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  UNIQUE(user_id, credential_id, cipher_revision)
);
CREATE INDEX IF NOT EXISTS user_credential_reference_owner_service ON user_credential_reference(user_id, service_key, id);
