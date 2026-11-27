-- 实体类型的抽取字段提示，跟类型本身住一起。
--
-- 这批 attributes 原来在天衍引擎自己那份重复的本体里（wonderwall/novel/ontology.ts）。
-- 那份表与拆书受控词表同名不同义，已造成真实数据丢失（那边 10 类关系有 7 类不在
-- 拆书白名单内，写边时被静默跳过）。现在天衍那份改为从受控词表派生，
-- attributes 一并搬进来——否则"唯一真相源"就只是半个：类型在库里可维护，
-- 抽取提示却还锁在代码里。
ALTER TABLE deconstruction_entity_type
  ADD COLUMN IF NOT EXISTS attributes text[] NOT NULL DEFAULT '{}';
