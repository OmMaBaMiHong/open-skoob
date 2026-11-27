-- 天衍种子的作者审阅结论。
--
-- 从 .skoob/tianyan-reviews.db（SQLite）迁来：审阅是**业务事实**（谁、什么时候、
-- 批没批），不是某一次运行的中间态，本来就该和其他业务表在一起。
--
-- seed / entity_review 整体存 JSONB：它们的形状由 zod schema 说了算
-- （SimulationSeedSchema / TianyanEntityReviewSchema），拆成列等于把 schema
-- 抄第二遍，改一次要改两处。状态单独提成列 —— 那是要拿来过滤的。
CREATE TABLE IF NOT EXISTS tianyan_seed_review (
  seed_id       TEXT PRIMARY KEY,
  seed          JSONB NOT NULL,
  entity_review JSONB NOT NULL,
  -- 冗余出来只为查询：seed.status / entityReview.status 的副本
  seed_status   TEXT NOT NULL DEFAULT '',
  review_status TEXT NOT NULL DEFAULT '',
  reviewer      TEXT NOT NULL DEFAULT '',
  updated_at    TIMESTAMPTZ NOT NULL
);

-- 列表页按时间倒序翻，「已批准的种子」是唯一的热查询。
CREATE INDEX IF NOT EXISTS tianyan_seed_review_updated_idx
  ON tianyan_seed_review (updated_at DESC, seed_id ASC);
CREATE INDEX IF NOT EXISTS tianyan_seed_review_approved_idx
  ON tianyan_seed_review (seed_status, review_status);
