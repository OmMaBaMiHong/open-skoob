-- 先落后洗：拆书发现的设定一律进库，清洗后再生效。
--
-- 原来的做法是「进门就拦」：模型没给 code、或 code 形状不合法，就学不进去，
-- 原词只留在边属性上——库里没有记录，没人扫得到，等于丢了。
--
-- 现在拦的位置换了：**不拦入库，拦生效**。
--   status='raw'    刚落进来，还没清洗。不参与归一、不进提示词、不当边标签。
--   status='active' 清洗完、名字合法，可以当 Cypher 边标签。
--   status='disabled' 停用。
--
-- 为什么「生效」这一关不能省：关系类型名会被字符串拼进 Cypher 的边标签
-- （`MERGE (a)-[r:名字]->(b)`，Cypher 不支持参数化边标签）。带反引号的名字
-- 进到那个位置就是注入执行，不是脏数据——没法「先让它进来再洗」。
-- 所以约束改成：**raw 可以没有合法名字，active 必须有**。

ALTER TABLE deconstruction_vocabulary
  -- 模型的原话，一律保留。这是清洗的原料，也是排查时唯一能还原现场的东西。
  ADD COLUMN IF NOT EXISTS raw text;

-- name 对 raw 行放开（还没起名字），对 active 行照旧强校验。
ALTER TABLE deconstruction_vocabulary ALTER COLUMN name DROP NOT NULL;
ALTER TABLE deconstruction_vocabulary DROP CONSTRAINT IF EXISTS deconstruction_vocabulary_name_shape;
ALTER TABLE deconstruction_vocabulary ADD CONSTRAINT deconstruction_vocabulary_name_shape CHECK (
  name IS NULL OR CASE kind
    WHEN 'relation' THEN name ~ '^[A-Z][A-Z0-9_]{0,63}$'
    WHEN 'entity'   THEN name ~ '^[A-Z][A-Za-z0-9]{0,63}$'
  END
);

ALTER TABLE deconstruction_vocabulary DROP CONSTRAINT IF EXISTS deconstruction_vocabulary_status_check;
ALTER TABLE deconstruction_vocabulary ADD CONSTRAINT deconstruction_vocabulary_status_check
  CHECK (status IN ('raw', 'active', 'disabled'));

-- **这条是安全边界**：生效的词条必须有合法名字，否则不可能被拼进 Cypher。
ALTER TABLE deconstruction_vocabulary ADD CONSTRAINT deconstruction_vocabulary_active_needs_name
  CHECK (status <> 'active' OR name IS NOT NULL);

-- raw 行没有 name，靠原词去重。
CREATE UNIQUE INDEX IF NOT EXISTS deconstruction_vocabulary_raw_unique
  ON deconstruction_vocabulary (kind, raw) WHERE name IS NULL;
