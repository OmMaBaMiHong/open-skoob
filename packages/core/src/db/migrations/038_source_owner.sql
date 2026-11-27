-- 母本归属：谁上传的谁管。
--
-- 上传/续传分片/收尾/删除只认主人；列表与阅读保持平台素材池（有意共享，
-- 种子审阅与拆书都以它为底料）。没有这列之前，A 传的版权母本任何人都能
-- 续传分片、收尾入库、删掉原件。
ALTER TABLE tianwang_upload ADD COLUMN IF NOT EXISTS owner_user_id TEXT;
ALTER TABLE tianwang_source ADD COLUMN IF NOT EXISTS owner_user_id TEXT;

CREATE INDEX IF NOT EXISTS tianwang_source_owner_idx
  ON tianwang_source (owner_user_id) WHERE owner_user_id IS NOT NULL;
