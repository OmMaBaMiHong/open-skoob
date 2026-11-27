-- 资产所有权与版本
--
-- 两类资产两套唯一性规则（见 docs/design/asset-ownership.md）：
--   唯一性资产（book）      slug 全局唯一 —— 《无限恐怖》就那一本，
--                          两份拆解是重复劳动，还会把图谱分裂成两张互不相干的图
--   多样性资产（其余）      (creator, slug) —— 写世界观有仙侠角度、克苏鲁角度，
--                          都该存在，列表里按创作者区分展示

-- 原来的 UNIQUE (type, slug, creator_user_id) 对多样性资产是对的，
-- 对 book 太松（同一本书能被多人各传一份）。给 book 单独加全局唯一。
CREATE UNIQUE INDEX IF NOT EXISTS asset_book_slug_unique
  ON asset (slug) WHERE type = 'book';

-- ── 谱系：别人的东西不能直接改，只能 fork ──
ALTER TABLE asset ADD COLUMN IF NOT EXISTS forked_from BIGINT REFERENCES asset(id) ON DELETE SET NULL;
ALTER TABLE asset ADD COLUMN IF NOT EXISTS fork_count INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS asset_forked_from_idx ON asset (forked_from) WHERE forked_from IS NOT NULL;

-- ── 版本快照：作者改动产生新版本，旧版本保留 ──
-- 引用方记 (asset_id, version)：作者把 v2 改成 v3，用 v2 写过书的人仍然引用 v2，
-- 能复现，也能主动升级。没有这张表，作者一改就会破坏所有已有引用。
CREATE TABLE IF NOT EXISTS asset_version (
  id          BIGSERIAL PRIMARY KEY,
  asset_id    BIGINT NOT NULL REFERENCES asset(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  -- 内容本体仍在图谱/文件里，这里存的是快照（Skill 正文 / 流派 md / 模板内容），
  -- 用于「复现某个历史版本」。大块内容（母本）走 blob_key，不进这里。
  content     JSONB NOT NULL DEFAULT '{}'::jsonb,
  changelog   TEXT NOT NULL DEFAULT '',
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (asset_id, version)
);
CREATE INDEX IF NOT EXISTS asset_version_asset_idx ON asset_version (asset_id, version DESC);

-- ── 勘误：唯一性资产的协作通道 ──
-- 《无限恐怖》被 A 拆了，B 发现档案有错——不是重传，是提交勘误。
-- 否则热门书的质量会锁死在第一个上传者的水平上，后来者只能干看。
CREATE TABLE IF NOT EXISTS asset_contribution (
  id           BIGSERIAL PRIMARY KEY,
  asset_id     BIGINT NOT NULL REFERENCES asset(id) ON DELETE CASCADE,
  contributor  TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('correction','addition','translation')),
  payload      JSONB NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','accepted','rejected')),
  review_note  TEXT,
  reviewed_by  TEXT,
  reviewed_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS asset_contribution_pending_idx
  ON asset_contribution (asset_id, created_at DESC) WHERE status = 'pending';
