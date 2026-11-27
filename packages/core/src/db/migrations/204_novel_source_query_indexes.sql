-- 母本查询链路精确索引与历史 locator 补齐：
-- 1. asset(type, graph_id)：graphAccessState / findPublishedNovelSources / assetAccessGate 按图谱直查。
-- 2. asset(slug COLLATE "C") 局部索引（仅 novel-source-%）：按 C 排序范围直查某本母本的 Skill，彻底消除全表扫与正则扫。
-- 3. book_catalog(graph_id)：按图谱查目录行。
-- 4. book((config->>'tianyanGraphId'))：按图谱查二创/作品行。
-- 5. book((locator->>'skill')) & tianwang_source((locator->>'skill'))：按 Skill 反查书记录。

CREATE INDEX IF NOT EXISTS asset_type_graph_id_idx
  ON asset (type, graph_id)
  WHERE graph_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS asset_novel_source_slug_c_idx
  ON asset (slug COLLATE "C")
  WHERE type = 'skill' AND slug LIKE 'novel-source-%';

CREATE INDEX IF NOT EXISTS book_catalog_graph_id_idx
  ON book_catalog (graph_id)
  WHERE graph_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS book_tianyan_graph_id_idx
  ON book ((config->>'tianyanGraphId'))
  WHERE config->>'tianyanGraphId' IS NOT NULL AND config->>'tianyanGraphId' <> '';

CREATE INDEX IF NOT EXISTS book_locator_skill_idx
  ON book ((locator->>'skill'))
  WHERE locator->>'skill' IS NOT NULL;

CREATE INDEX IF NOT EXISTS tianwang_source_locator_skill_idx
  ON tianwang_source ((locator->>'skill'))
  WHERE locator->>'skill' IS NOT NULL;

-- 安全补齐历史母本记录上的 locator / locator.skill（严格遵循 NovelSourceLocatorSchema；坏 JSON 自动跳过）。
DO $$
DECLARE
  rec RECORD;
  payload jsonb;
  loc_kind text;
  loc_id text;
  graph_id text;
  rev text;
BEGIN
  FOR rec IN
    SELECT a.id, a.slug, ac.content
    FROM asset a
    JOIN asset_content ac ON ac.asset_id = a.id AND ac.path = 'novel-skill.json'
    WHERE a.type = 'skill' AND a.slug LIKE 'novel-source-%'
    ORDER BY a.id DESC
  LOOP
    BEGIN
      payload := rec.content::jsonb;
    EXCEPTION WHEN others THEN
      CONTINUE;
    END;

    IF payload->>'id' IS DISTINCT FROM rec.slug THEN
      CONTINUE;
    END IF;

    loc_kind := COALESCE(NULLIF(payload->'locator'->>'kind', ''), 'source');
    loc_id := COALESCE(NULLIF(payload->'locator'->>'id', ''), NULLIF(payload->>'sourceBookId', ''));
    graph_id := COALESCE(NULLIF(payload->>'graphId', ''), loc_id);
    rev := NULLIF(payload->>'indexRevision', '');

    IF loc_id IS NULL OR graph_id IS NULL THEN
      CONTINUE;
    END IF;

    IF loc_kind = 'source' THEN
      UPDATE tianwang_source
      SET locator = locator || jsonb_build_object('skill', rec.slug),
          updated_at = now()
      WHERE source_id = loc_id
        AND locator IS NOT NULL
        AND (locator->>'skill' IS NULL OR locator->>'skill' = '');

      IF rev IS NOT NULL AND rev ~ '^[a-f0-9]{64}$' THEN
        UPDATE tianwang_source
        SET locator = jsonb_build_object(
              'version', 1,
              'kind', 'source',
              'id', loc_id,
              'indexRevision', rev,
              'graphId', graph_id,
              'rag', jsonb_build_object(
                'opening', 'book:' || graph_id || ':opening',
                'chapters', 'book:' || graph_id || ':chapters',
                'structure', 'book:' || graph_id || ':structure',
                'agents', 'book:' || graph_id || ':agents'
              ),
              'chapterIndex', 'tianwang/sources/' || loc_id || '/analysis-book/story/index/tianwang-index.v2.json',
              'chapterRoot', 'tianwang/sources/' || loc_id || '/analysis-book/',
              'canonical', 'tianwang/sources/' || loc_id || '/canonical/source.txt',
              'skill', rec.slug
            ) || CASE
              WHEN original_file_name IS NOT NULL AND original_file_name <> ''
                THEN jsonb_build_object('original', 'tianwang/sources/' || loc_id || '/original/' || original_file_name)
              ELSE '{}'::jsonb
            END,
            updated_at = now()
        WHERE source_id = loc_id
          AND locator IS NULL;
      END IF;
    ELSIF loc_kind = 'book' THEN
      UPDATE book
      SET locator = locator || jsonb_build_object('skill', rec.slug)
      WHERE slug = loc_id
        AND locator IS NOT NULL
        AND (locator->>'skill' IS NULL OR locator->>'skill' = '');

      IF rev IS NOT NULL AND rev ~ '^[a-f0-9]{64}$' THEN
        UPDATE book
        SET locator = jsonb_build_object(
              'version', 1,
              'kind', 'book',
              'id', loc_id,
              'indexRevision', rev,
              'graphId', graph_id,
              'rag', jsonb_build_object('chapters', loc_id),
              'chapterIndex', 'books/' || loc_id || '/story/index/tianwang-index.v2.json',
              'chapterRoot', 'books/' || loc_id || '/',
              'skill', rec.slug
            )
        WHERE slug = loc_id
          AND locator IS NULL;
      END IF;
    END IF;
  END LOOP;
END $$;
