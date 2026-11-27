-- 主键改数字：schema_migration（单独一批）。
--
-- 这张表要单独拿出来，是因为它**自指**：这条迁移正跑在迁移执行器为它开的
-- 事务里，而执行器收尾那句是
--
--   INSERT INTO schema_migration (name, sha256) VALUES ($1,$2)
--     ON CONFLICT (name) DO UPDATE SET ...
--
-- `ON CONFLICT (name)` 要靠 name 上的唯一索引来推断冲突目标。所以顺序必须是：
-- 先建好 schema_migration_key（name 唯一），再撤主键——中间任何一刻 name 上
-- 都有唯一约束，收尾那句才不会报 "no unique or exclusion constraint matching
-- the ON CONFLICT specification"。
--
-- 万一还是失败：整条迁移在事务里回滚，这一条也不会被记成已应用，
-- 下次重跑即可。改坏迁移记账表的代价太大，所以宁可多写这段注释。
--
-- 目标形态与其余表一致（见 093）：id BIGINT 主键 + 原键降级为唯一约束。
-- name 列**不改名**——它不叫 id，不占位置。
--
-- 幂等：先判存在再加，`--reapply` 重跑安全。
DO $$
BEGIN
  IF to_regclass('schema_migration') IS NULL THEN RETURN; END IF;

  -- ① 先立唯一约束，保证 name 上的唯一性从头到尾没有空窗。
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = to_regclass('schema_migration')
                    AND conname = 'schema_migration_key') THEN
    ALTER TABLE schema_migration ADD CONSTRAINT schema_migration_key UNIQUE (name);
  END IF;

  -- ② 再撤旧主键。
  ALTER TABLE schema_migration DROP CONSTRAINT IF EXISTS schema_migration_pkey;
  ALTER TABLE schema_migration ALTER COLUMN name SET NOT NULL;

  -- ③ 数字身份。
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = to_regclass('schema_migration')
                    AND attname = 'id' AND attnum > 0) THEN
    ALTER TABLE schema_migration
      ADD COLUMN id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY;
  END IF;

  RAISE NOTICE '[095] schema_migration 主键 (name) → id BIGINT';
END $$;
