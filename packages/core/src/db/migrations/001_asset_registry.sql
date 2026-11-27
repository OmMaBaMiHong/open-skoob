-- 资产登记与使用计量（P0）
--
-- 为什么独立一个库而不是借 sub2api 的表：
--   sub2api 用 Atlas 管理 schema（atlas_schema_revisions），往它的 public 里加表
--   会在下次迁移时冲突；而且它已有 api_keys 表，名字直接撞。共用实例、独立库，
--   互不干扰，跨库只用 sub2api_user_id 做逻辑关联（不建外键）。
--
-- 为什么这些数据不放图谱：
--   图谱擅长「苏离和忆栈是什么关系」，不擅长「这资产被下了多少次、本月该结算
--   多少」。后者要事务、索引、聚合，且使用记录是写多读多的时序数据，堆进 Neo4j
--   既贵又慢。各用各的强项，靠 graph_id 关联。

CREATE TABLE IF NOT EXISTS asset (
  id              BIGSERIAL PRIMARY KEY,
  -- book=拆书/写书产出的完整资产；其余对应图谱里的三类模板
  type            TEXT NOT NULL CHECK (type IN ('book','genre','agent','setting')),
  slug            TEXT NOT NULL,
  title           TEXT NOT NULL,
  author          TEXT,
  -- sub2api 的用户 id。跨库不建外键，只作逻辑关联。
  creator_user_id TEXT,
  creator_name    TEXT,
  visibility      TEXT NOT NULL DEFAULT 'private'
                    CHECK (visibility IN ('private','unlisted','public')),
  review_status   TEXT NOT NULL DEFAULT 'pending'
                    CHECK (review_status IN ('pending','approved','rejected')),
  -- 知识本体在 Neo4j 的哪张图里；大块内容（资产包 zip/正文）在对象存储的哪个 key
  graph_id        TEXT,
  blob_key        TEXT,
  summary         TEXT NOT NULL DEFAULT '',
  tags            TEXT[] NOT NULL DEFAULT '{}',
  version         INTEGER NOT NULL DEFAULT 1,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 同一创作者不能重复登记同一 slug 的同类资产（重复上传应走版本号）
  UNIQUE (type, slug, creator_user_id)
);

CREATE INDEX IF NOT EXISTS asset_public_idx
  ON asset (type, created_at DESC)
  WHERE visibility = 'public' AND review_status = 'approved';
CREATE INDEX IF NOT EXISTS asset_creator_idx ON asset (creator_user_id, created_at DESC);

-- 使用记录：谁用了什么。热度展示与创作者分成都从这里聚合。
CREATE TABLE IF NOT EXISTS asset_usage (
  id         BIGSERIAL PRIMARY KEY,
  asset_id   BIGINT NOT NULL REFERENCES asset(id) ON DELETE CASCADE,
  version    INTEGER NOT NULL DEFAULT 1,
  user_id    TEXT,
  -- create_book=建书时引用；deconstruct_ref=拆书参考；api_call=数据 API 调用
  context    TEXT NOT NULL DEFAULT 'create_book'
               CHECK (context IN ('create_book','deconstruct_ref','api_call')),
  used_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS asset_usage_asset_idx ON asset_usage (asset_id, used_at DESC);
CREATE INDEX IF NOT EXISTS asset_usage_user_idx  ON asset_usage (user_id, used_at DESC);

-- updated_at 自动维护，省得每个写入点都记得改
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS asset_touch ON asset;
CREATE TRIGGER asset_touch BEFORE UPDATE ON asset
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
