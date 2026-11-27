-- 资产关联字段（不做孤岛）
--
-- 一本书拆完之后，它的四样东西必须能互相找到：
--   母本      s3://…            → asset.blob_key（已有）
--   图谱      Graph {graph_id}  → asset.graph_id（已有）
--   专家团    (Graph)-[:HAS_ENTITY]->(Entity)  → 按 graph_id 查图谱
--   书目      book_catalog.slug → asset.slug
--
-- 前三样的钥匙都是 graph_id，但此前**书目表里看不到**：要先 JOIN asset 才知道
-- 这本书的图谱在哪、母本在哪、专家团多大。书目列表是最高频的查询（211 本一次拉），
-- 每行再去 JOIN 一次不划算，所以这里冗余几个只增不改的关联字段。

ALTER TABLE book_catalog ADD COLUMN IF NOT EXISTS graph_id TEXT;
ALTER TABLE book_catalog ADD COLUMN IF NOT EXISTS source_blob_key TEXT;
-- 专家团规模。真正的成员在图谱里（按 graph_id 查），这里只存计数用于列表展示：
-- 「已拆解 · 22 位专家」比「已拆解」有说服力得多。
ALTER TABLE book_catalog ADD COLUMN IF NOT EXISTS agent_count INTEGER NOT NULL DEFAULT 0;
-- 上传人与拆书人分开：可能是同一个人，也可能 A 拆了本地用、B 上传到平台。
-- 奖励发给上传人，署名给拆书人。
ALTER TABLE book_catalog ADD COLUMN IF NOT EXISTS uploaded_by TEXT;
ALTER TABLE book_catalog ADD COLUMN IF NOT EXISTS uploaded_at TIMESTAMPTZ;

-- asset 侧同样记专家团规模，避免每次展示都去数图谱。
ALTER TABLE asset ADD COLUMN IF NOT EXISTS agent_count INTEGER NOT NULL DEFAULT 0;
-- 母本版本：evidenceRef 靠它定位到正确的那一版原文（换版本不覆盖）。
ALTER TABLE asset ADD COLUMN IF NOT EXISTS source_revision TEXT;

-- 已拆书的列表查询：状态 + 有图谱，一次命中。
CREATE INDEX IF NOT EXISTS book_catalog_ready_idx
  ON book_catalog (deconstruction_status, agent_count DESC)
  WHERE deconstruction_status = 'ready';
