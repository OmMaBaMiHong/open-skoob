-- Only reuse measured source counts whose revision matches the registered asset.
UPDATE book_catalog AS c SET total_words = r.word_count
FROM (SELECT DISTINCT ON (slug, source_revision) slug, source_revision, word_count
      FROM deconstruction_cost_run WHERE word_count > 0
      ORDER BY slug, source_revision, started_at DESC) AS r
WHERE c.total_words IS NULL AND c.slug = r.slug AND (c.graph_id IS NULL OR c.graph_id = r.slug)
  AND EXISTS (SELECT 1 FROM asset a WHERE a.id = c.asset_id AND a.source_revision = r.source_revision);
