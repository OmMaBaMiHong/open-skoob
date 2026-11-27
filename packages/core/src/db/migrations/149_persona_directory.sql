-- 智能体目录投影；身份、画像、方法正文和记忆仍沿用原存储。
ALTER TABLE agent_catalog ADD COLUMN evolution_stage smallint CHECK (evolution_stage IN (1,2,3)),
  ADD COLUMN resource_version integer,
  ADD COLUMN skill_asset_ids jsonb NOT NULL DEFAULT '[]';
CREATE INDEX agent_catalog_viewer_idx ON agent_catalog(creator_user_id,status,id);

CREATE OR REPLACE FUNCTION sync_template_card(a asset) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF a.type='genre' THEN
    INSERT INTO genre_catalog(slug,name,description,tags,asset_id,graph_id,creator_user_id,
      visibility,review_status,category_slug,cover_key,cover_url,resource_version)
    VALUES(a.slug,a.title,COALESCE(a.summary,''),COALESCE(a.tags,'{}'),a.id,a.graph_id,
      a.creator_user_id,a.visibility,a.review_status,a.category_slug,COALESCE(a.cover_key,''),a.cover_url,
      CASE WHEN a.graph_id LIKE 'template-resource:%' THEN a.version END)
    ON CONFLICT(slug) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,
      tags=EXCLUDED.tags,graph_id=EXCLUDED.graph_id,creator_user_id=EXCLUDED.creator_user_id,
      visibility=EXCLUDED.visibility,review_status=EXCLUDED.review_status,category_slug=EXCLUDED.category_slug,
      cover_key=EXCLUDED.cover_key,cover_url=EXCLUDED.cover_url,resource_version=EXCLUDED.resource_version,
      asset_id=EXCLUDED.asset_id,updated_at=now()
    WHERE genre_catalog.asset_id IS NULL OR genre_catalog.asset_id=EXCLUDED.asset_id;
  ELSIF a.type IN ('agent','setting') THEN
    INSERT INTO agent_catalog(slug,name,kind,category_slug,summary,tags,asset_id,graph_id,
      creator_user_id,visibility,review_status,author,cover_key,cover_url,resource_version)
    VALUES(a.slug,a.title,CASE WHEN a.type='setting' OR a.slug IN
      ('person','deity','location','creature','faction','ability','artifact','concept','profession')
      THEN 'setting' ELSE 'role' END,
      a.category_slug,COALESCE(a.summary,''),COALESCE(a.tags,'{}'),a.id,a.graph_id,a.creator_user_id,
      a.visibility,a.review_status,a.author,COALESCE(a.cover_key,''),a.cover_url,
      CASE WHEN a.graph_id LIKE 'template-resource:%' THEN a.version END)
    ON CONFLICT(slug) DO UPDATE SET name=EXCLUDED.name,summary=EXCLUDED.summary,tags=EXCLUDED.tags,
      kind=EXCLUDED.kind,category_slug=EXCLUDED.category_slug,graph_id=EXCLUDED.graph_id,
      creator_user_id=EXCLUDED.creator_user_id,visibility=EXCLUDED.visibility,
      review_status=EXCLUDED.review_status,author=EXCLUDED.author,cover_key=EXCLUDED.cover_key,
      cover_url=EXCLUDED.cover_url,asset_id=EXCLUDED.asset_id,
      resource_version=EXCLUDED.resource_version,updated_at=now()
    WHERE agent_catalog.asset_id IS NULL OR agent_catalog.asset_id=EXCLUDED.asset_id;
  END IF;
END $$;
SELECT sync_template_card(a) FROM asset a WHERE type IN ('agent','setting');
