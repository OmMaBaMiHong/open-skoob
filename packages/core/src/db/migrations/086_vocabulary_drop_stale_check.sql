-- 清掉 084 建表时留下的 `_v2` 约束名。
--
-- 084 用 `deconstruction_vocabulary_v2` 建表再 RENAME，Postgres **只改表名、
-- 不改约束名**，于是约束叫 `deconstruction_vocabulary_v2_status_check`。
-- 085 想换掉 status 的取值范围时写的是 `DROP CONSTRAINT IF EXISTS
-- deconstruction_vocabulary_status_check`——名字对不上，IF EXISTS 让它静默
-- 什么都没做，旧约束（只允许 active/disabled）还在管着。
--
-- 后果是「先落后洗」整个失效：status='raw' 的行一律写不进去，而调用方
-- 对写入失败是 `.catch(() => [])`，于是没有任何报错，发现的新设定悄悄全丢。
--
-- 教训：RENAME TABLE 不会重命名约束；`DROP CONSTRAINT IF EXISTS` 写错名字
-- 是静默的。要换约束就得按**真实名字**删。
ALTER TABLE deconstruction_vocabulary
  DROP CONSTRAINT IF EXISTS deconstruction_vocabulary_v2_status_check;

-- 另外两条 `_v2_` 约束内容是对的，只是名字带着历史包袱，一并规整。
ALTER TABLE deconstruction_vocabulary
  RENAME CONSTRAINT deconstruction_vocabulary_v2_kind_check TO deconstruction_vocabulary_kind_check;
ALTER TABLE deconstruction_vocabulary
  RENAME CONSTRAINT deconstruction_vocabulary_v2_source_check TO deconstruction_vocabulary_source_check;
ALTER INDEX IF EXISTS deconstruction_vocabulary_v2_pkey
  RENAME TO deconstruction_vocabulary_pkey;
