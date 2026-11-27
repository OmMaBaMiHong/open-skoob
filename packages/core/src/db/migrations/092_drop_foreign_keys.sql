-- 拆掉库里仅存的外键。
--
-- 仓库规矩：**全库单表查询，不建外键，不用 JOIN**（含 LEFT/OUTER JOIN）。
-- 关联一律按数字 id 分两次查、在内存里拼。
--
-- 088_relation_resolution.sql 建 deconstruction_relation_resolution 时，
-- 给 concept_id 挂了 `REFERENCES deconstruction_vocabulary(id)`。那条迁移
-- 2026-09-23 已经上线，按「迁移只增不改」不能回去改它，所以在这里补一刀。
--
-- 去掉外键不等于放弃约束，只是把它挪回应用层：
--   · concept_id 仍然是 uuid 列，仍然只该填词表里真实存在的概念；
--   · 同表上那条 CHECK（resolved 必须有 concept_id、非 resolved 必须没有）
--     是**单表内**的约束，不跨表，保留不动。
--
-- 写成先判存在再删：重复执行安全，全新库上（那时表尚未建好或约束名不同）
-- 也不会报错。
--
-- ⚠️ 表名**不要写死 public.**。测试用的是同一个库里的独立 schema
-- （`__tests__/helpers/pg-catalog-schema.ts`），写死 public 会让这条迁移在
-- 测试 schema 里去删生产 schema 的约束——既删错对象，又让隔离 schema 里的
-- 外键原样留着。不加前缀，按 search_path 解析，两边都对。
DO $$
DECLARE
  tbl      regclass := to_regclass('deconstruction_relation_resolution');
  con_name TEXT;
BEGIN
  IF tbl IS NULL THEN
    RETURN;
  END IF;
  FOR con_name IN
    SELECT c.conname FROM pg_constraint c WHERE c.contype = 'f' AND c.conrelid = tbl
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', tbl::text, con_name);
  END LOOP;
END $$;
