-- 主键改数字：第 1 批（工作流与工作台，5 张表）。
--
-- ── 目标形态照 `asset` 表 ──
--
-- 仓库里 `asset` 早就是对的：`asset(id BIGINT, slug TEXT UNIQUE)`。
-- 全库统一成这个形态：身份是数字，原来的业务键降级为唯一约束。
--
-- 本批这 5 张表的原主键列**不叫 id**（workflow_id / event_id / book_id），
-- 所以只是加一个数字主键、把原键改成 UNIQUE，**列名一个都不改**。
-- 因此现有 SQL 一行都不用动：`WHERE workflow_id = $1` 照样走唯一索引。
--
-- 分批的原因：一次性横扫 69 张表的迁移没人会真读一遍，而主键是最不该
-- 「大概没问题」的东西。按域切开，每批都能独立复核、独立回滚。
--
-- 不建外键（见 092）：全库单表查询，这里只动主键与唯一约束。
--
-- 幂等：唯一约束与数字主键都先判存在再加，`--reapply` 重跑安全。
DO $$
DECLARE
  spec CONSTANT JSONB := '{
    "workflow_streams":   ["workflow_id"],
    "workflow_events":    ["event_id"],
    "workflow_leases":    ["workflow_id"],
    "workflow_artifact":  ["workflow_id", "step_id", "artifact_id"],
    "workbench_streams":  ["book_id"]
  }';
  tbl  TEXT;
  cols TEXT[];
  col  TEXT;
BEGIN
  FOR tbl, cols IN
    SELECT key, ARRAY(SELECT jsonb_array_elements_text(value)) FROM jsonb_each(spec)
  LOOP
    CONTINUE WHEN to_regclass(tbl) IS NULL;

    -- 原主键降级。先解约束，再补 NOT NULL——DROP PRIMARY KEY 不保证留下它。
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', tbl, tbl || '_pkey');
    FOREACH col IN ARRAY cols LOOP
      EXECUTE format('ALTER TABLE %I ALTER COLUMN %I SET NOT NULL', tbl, col);
    END LOOP;

    -- 原来的业务唯一性原样接住，现有 SQL 才不用改。
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = to_regclass(tbl) AND conname = tbl || '_key') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I UNIQUE (%s)', tbl, tbl || '_key',
                     (SELECT string_agg(quote_ident(x), ', ') FROM unnest(cols) AS x));
    END IF;

    -- 数字身份。GENERATED ALWAYS：不给应用留手写 id 的口子。
    IF NOT EXISTS (SELECT 1 FROM pg_attribute
                    WHERE attrelid = to_regclass(tbl) AND attname = 'id' AND attnum > 0) THEN
      EXECUTE format(
        'ALTER TABLE %I ADD COLUMN id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY', tbl);
    END IF;

    RAISE NOTICE '[093] % 主键 (%) → id BIGINT', tbl, array_to_string(cols, ', ');
  END LOOP;
END $$;
