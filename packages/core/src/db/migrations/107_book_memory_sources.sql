-- Persist the authority selected for a book; a process option must not roll it back.
ALTER TABLE book ADD COLUMN IF NOT EXISTS memory_source_version SMALLINT NOT NULL DEFAULT 0
  CHECK(memory_source_version IN (0,1));
ALTER TABLE book_chapter ADD COLUMN IF NOT EXISTS source_ref TEXT;
ALTER TABLE book_chapter ADD COLUMN IF NOT EXISTS source_revision TEXT;

-- Preserve books already written through the M1 development adapter.
UPDATE book b SET memory_source_version=1 WHERE memory_source_version=0 AND EXISTS (
  SELECT 1 FROM agent_memory_sources s WHERE s.owner_id=b.owner_user_id
    AND s.scope->>'domain'='book' AND s.scope->>'domainId'=b.slug AND s.scope->>'branchKey'='main'
);
