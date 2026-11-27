-- Preserve versioned recording references when a creator removes their voice from the library.
ALTER TABLE asset ADD COLUMN IF NOT EXISTS voice_deleted_at TIMESTAMPTZ;
