-- 天王书目 + 上传激励（P0.5）
--
-- 为什么书目要单独一张表，不复用 asset：
--   asset      = 已经有实体资产的东西（拆完/写完才有：图谱、智能体、母本）
--   book_catalog = 待拆的**书目**，211 本里绝大多数永远只是一个名字
-- 两者语义不同、生命周期不同（书目常驻，资产按人按版本增长），塞一张表里
-- 会让 asset 表大部分行的 graph_id/blob_key 都是空的。用 slug 关联。
--
-- 为什么书目要从编译期常量搬进来：
--   现在 211 本硬编码在 data/tianwang-catalog.ts，导致
--     1. 加书要改代码发版；
--     2. 拆书状态是算出来的（扫本地 skills 目录），**只反映本机**——
--        别的用户拆过这本书，你这台看不到；
--     3. 没法记「谁拆的、拆了几次、悬赏多少」这类平台事实。

CREATE TABLE IF NOT EXISTS book_catalog (
  id              BIGSERIAL PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  author          TEXT,
  -- 分类与标签沿用现有 catalog 的字段，便于一次性导入
  category        TEXT,
  year            TEXT,
  tags            TEXT[] NOT NULL DEFAULT '{}',
  short_description TEXT NOT NULL DEFAULT '',
  /**
   * 拆书状态。这是**平台级**状态，不是本机状态：
   * 任何用户拆完并上传后置 ready，所有人都能直接使用。
   */
  deconstruction_status TEXT NOT NULL DEFAULT 'not_started'
    CHECK (deconstruction_status IN ('not_started','in_progress','ready','failed')),
  -- 谁先拆出来的（先到先得，与 publish 端点的去重一致）
  deconstructed_by TEXT,
  deconstructed_at TIMESTAMPTZ,
  -- 拆好的资产（asset.id）；未拆时为空
  asset_id        BIGINT REFERENCES asset(id) ON DELETE SET NULL,
  /**
   * 悬赏：鼓励用户去拆热门但还没人拆的书。
   * 冗余字段，先留位——发放走 sub2api 兑换码，这里只记账面价值。
   */
  bounty_amount   NUMERIC(10,2) NOT NULL DEFAULT 0,
  -- 前端排序用：越高越该被推到「待拆书」列表前面
  popularity      INTEGER NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS book_catalog_status_idx
  ON book_catalog (deconstruction_status, popularity DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS book_catalog_author_idx ON book_catalog (author);

DROP TRIGGER IF EXISTS book_catalog_touch ON book_catalog;
CREATE TRIGGER book_catalog_touch BEFORE UPDATE ON book_catalog
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ── 上传激励 ──────────────────────────────────────────────────────────────
-- 结算走 sub2api 兑换码（已有通道），这里只做账本：
-- 发了什么、核销没有。没有账本就查不出「这个月发了多少奖励」。
ALTER TABLE asset ADD COLUMN IF NOT EXISTS reward_amount NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE asset ADD COLUMN IF NOT EXISTS reward_code TEXT;
ALTER TABLE asset ADD COLUMN IF NOT EXISTS reward_status TEXT NOT NULL DEFAULT 'none'
  CHECK (reward_status IN ('none','issued','redeemed','revoked'));
ALTER TABLE asset ADD COLUMN IF NOT EXISTS reward_issued_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS asset_reward_idx
  ON asset (reward_status, reward_issued_at DESC)
  WHERE reward_status <> 'none';
