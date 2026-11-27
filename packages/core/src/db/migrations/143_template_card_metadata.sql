-- 列表只读各自户口表；写入时同步权限、封面与版本，查询时不拼资产/正文/图谱。
ALTER TABLE genre_catalog
  ADD COLUMN creator_user_id text,
  ADD COLUMN visibility text NOT NULL DEFAULT 'private',
  ADD COLUMN review_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN category_slug text,
  ADD COLUMN cover_key text NOT NULL DEFAULT '',
  ADD COLUMN cover_url text,
  ADD COLUMN resource_version integer,
  ADD COLUMN bounty_amount numeric NOT NULL DEFAULT 0,
  ADD COLUMN bounty_asset_id bigint;
ALTER TABLE agent_catalog
  ADD COLUMN creator_user_id text,
  ADD COLUMN visibility text NOT NULL DEFAULT 'private',
  ADD COLUMN review_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN author text,
  ADD COLUMN cover_key text NOT NULL DEFAULT '',
  ADD COLUMN cover_url text;
CREATE INDEX genre_catalog_viewer_idx ON genre_catalog(creator_user_id, position, id);

-- 覆盖所有现有写入者（注册、发布、撤回、换封面、删除），与资产变更同事务生效。
CREATE FUNCTION sync_template_card(a asset) RETURNS void LANGUAGE plpgsql AS $$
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
  ELSIF a.type='agent' THEN
    INSERT INTO agent_catalog(slug,name,kind,category_slug,summary,tags,asset_id,graph_id,
      creator_user_id,visibility,review_status,author,cover_key,cover_url)
    VALUES(a.slug,a.title,CASE WHEN a.slug LIKE 'agent-%' THEN 'role' ELSE 'setting' END,
      a.category_slug,COALESCE(a.summary,''),COALESCE(a.tags,'{}'),a.id,a.graph_id,a.creator_user_id,
      a.visibility,a.review_status,a.author,COALESCE(a.cover_key,''),a.cover_url)
    ON CONFLICT(slug) DO UPDATE SET name=EXCLUDED.name,summary=EXCLUDED.summary,tags=EXCLUDED.tags,
      category_slug=EXCLUDED.category_slug,graph_id=EXCLUDED.graph_id,creator_user_id=EXCLUDED.creator_user_id,
      visibility=EXCLUDED.visibility,review_status=EXCLUDED.review_status,author=EXCLUDED.author,
      cover_key=EXCLUDED.cover_key,cover_url=EXCLUDED.cover_url,asset_id=EXCLUDED.asset_id,updated_at=now()
    WHERE agent_catalog.asset_id IS NULL OR agent_catalog.asset_id=EXCLUDED.asset_id;
  END IF;
END $$;
SELECT sync_template_card(a) FROM asset a WHERE type IN ('genre','agent');
-- 未匹配到资产的旧目录保持默认私有，不猜测正文或恢复状态。

CREATE FUNCTION sync_template_card_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND (OLD.type IS DISTINCT FROM NEW.type OR OLD.slug IS DISTINCT FROM NEW.slug)) THEN
    DELETE FROM genre_catalog WHERE asset_id=OLD.id;
    DELETE FROM agent_catalog WHERE asset_id=OLD.id;
  END IF;
  IF TG_OP<>'DELETE' THEN PERFORM sync_template_card(NEW); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER asset_template_card_change AFTER INSERT OR UPDATE OR DELETE ON asset
  FOR EACH ROW EXECUTE FUNCTION sync_template_card_change();

CREATE FUNCTION sync_genre_bounty_card() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.type='genre' THEN
    UPDATE genre_catalog SET bounty_amount=0,bounty_asset_id=NULL
      WHERE bounty_asset_id=NEW.asset_id;
    UPDATE genre_catalog SET status=CASE WHEN NEW.winner_resource_id IS NULL THEN 'draft' ELSE 'retired' END,
      bounty_amount=NEW.amount_yuan,bounty_asset_id=NEW.asset_id,updated_at=now() WHERE asset_id=NEW.asset_id;
    UPDATE genre_catalog SET bounty_amount=NEW.amount_yuan,bounty_asset_id=NEW.asset_id,updated_at=now()
      WHERE asset_id=NEW.winner_resource_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER genre_bounty_card_change AFTER INSERT OR UPDATE ON template_bounty
  FOR EACH ROW EXECUTE FUNCTION sync_genre_bounty_card();
UPDATE template_bounty SET amount_yuan=amount_yuan;
