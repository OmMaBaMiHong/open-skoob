-- 204 chose the newest manifest by asset ID when filling a missing link.
-- Keep the locator's graph and index revision, and repair only its Skill link.
CREATE TEMP TABLE novel_source_locator_link_repairs ON COMMIT DROP AS
WITH locators AS (
  SELECT 'source' AS kind, source_id AS source_key, locator FROM tianwang_source WHERE locator IS NOT NULL
  UNION ALL
  SELECT 'book', slug, locator FROM book WHERE locator IS NOT NULL
), targets AS (
  SELECT kind, source_key, locator, locator->>'skill' AS current_skill,
    'novel-source-' || regexp_replace(locator->>'graphId', '[._]+', '-', 'g') || '-' ||
      left(locator->>'indexRevision', 12) AS revision_skill
  FROM locators
  WHERE locator->>'kind' = kind AND locator->>'id' = source_key
    AND locator->>'graphId' <> '' AND locator->>'indexRevision' ~ '^[a-f0-9]{64}$'
)
SELECT target.kind, target.source_key, target.locator, verified.slug AS skill
FROM targets target
LEFT JOIN LATERAL (
  SELECT a.slug
  FROM asset a
  JOIN asset_content ac ON ac.asset_id = a.id AND ac.path = 'novel-skill.json'
  CROSS JOIN LATERAL (
    SELECT CASE WHEN pg_input_is_valid(ac.content, 'jsonb') THEN ac.content::jsonb END AS value
  ) manifest
  WHERE a.type = 'skill' AND a.slug IN (target.current_skill, target.revision_skill)
    AND manifest.value->>'id' = a.slug AND manifest.value->>'kind' = 'novel-source'
    AND manifest.value->>'graphId' = target.locator->>'graphId'
    AND manifest.value->>'indexRevision' = target.locator->>'indexRevision'
    AND coalesce(manifest.value #>> '{locator,kind}', 'source') = target.kind
    AND coalesce(manifest.value #>> '{locator,id}', manifest.value->>'sourceBookId') = target.source_key
    AND (SELECT count(*) FROM asset same WHERE same.type = 'skill' AND same.slug = a.slug) = 1
  ORDER BY (a.slug = target.current_skill) DESC NULLS LAST
  LIMIT 1
) verified ON true
WHERE target.current_skill IS DISTINCT FROM verified.slug;

UPDATE tianwang_source s
SET locator = CASE WHEN r.skill IS NULL THEN s.locator - 'skill'
                   ELSE jsonb_set(s.locator, '{skill}', to_jsonb(r.skill)) END
FROM novel_source_locator_link_repairs r
WHERE r.kind = 'source' AND s.source_id = r.source_key AND s.locator = r.locator;

UPDATE book b
SET locator = CASE WHEN r.skill IS NULL THEN b.locator - 'skill'
                   ELSE jsonb_set(b.locator, '{skill}', to_jsonb(r.skill)) END
FROM novel_source_locator_link_repairs r
WHERE r.kind = 'book' AND b.slug = r.source_key AND b.locator = r.locator;
