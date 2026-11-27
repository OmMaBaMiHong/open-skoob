-- 主键改数字：最后 26 张——原主键列就叫 `id`，要先给它腾名字。
--
-- ── 和前几批的区别 ──
--
-- 093/094/095 那 43 张表的原主键列叫 book_id / workflow_id / name 之类，
-- 不占 `id` 这个名字，所以只加数字主键、列名一个不改，代码零改动。
--
-- 本批这 26 张的主键列**就叫 id，而且是 text**。要让 `id` 变成数字身份，
-- 只能先把原来那个 text 的 id 改名。改成 `slug`——和 `asset` 表一致：
--
--   改前：book(id TEXT PRIMARY KEY, ...)
--   改后：book(id BIGINT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, ...)
--
-- ── 为什么是改名，不是给数字键另起个 row_id ──
--
-- 另起名字（row_id）代码一行都不用改，但库里会同时存在两个 id：
-- 一个 text 一个 bigint。下一个人必然用错，而且错得很安静。
-- 改名会让所有没跟上的 SQL 立刻报
-- `invalid input syntax for type bigint`——**响亮地失败**。
-- 宁可炸，不要两套 id 并存。
--
-- ── 这批一落地，代码必须同时上 ──
--
-- 迁移先上、代码后上会让线上全面报错：所有 `WHERE id = '<书名>'` 都会挂。
-- 所以发布顺序是「代码改完 → 构建镜像 → 停机 → 跑迁移 → 切镜像」，
-- 中间不存在先改库的安全窗口。
--
-- 幂等：已经改过名的表不会再命中（那时 id 已经是 bigint），
-- `--reapply` 重跑安全。
DO $$
DECLARE
  spec CONSTANT JSONB := '{
    "tianmo_hot_item":            ["id"],
    "tianmo_topic":               ["id"],
    "tianmo_run":                 ["id"],
    "tianmo_schedule":            ["id"],
    "tianmo_adaptation_run":      ["id"],
    "tianmo_brainstorm_card":     ["id"],
    "tianmo_copy_cleanup_archive": ["id"],
    "hotboard_keyword_board":     ["id"],
    "llm_route_purpose":          ["id"],
    "model_call_leases":          ["id"],
    "factory_task":               ["id"],
    "tianwang_upload":            ["id"],
    "deconstruction_gate":        ["id"],
    "deconstruction_master":      ["id"],
    "studio_agent_jobs":          ["id"],
    "agent_artifact":             ["id", "revision"],
    "agent_attachment":           ["id"],
    "agent_input":                ["id"],
    "agent_running_preview":      ["id"],
    "agent_skill_trial":          ["id"],
    "agent_tool_call":            ["id"],
    "agent_workspace":            ["id"],
    "agent_session":              ["id"],
    "agent_run":                  ["id"],
    "app_user":                   ["id"],
    "book":                       ["id"]
  }';
  tbl  TEXT;
  cols TEXT[];
  final TEXT[];
  col  TEXT;
BEGIN
  FOR tbl, cols IN
    SELECT key, ARRAY(SELECT jsonb_array_elements_text(value)) FROM jsonb_each(spec)
  LOOP
    CONTINUE WHEN to_regclass(tbl) IS NULL;
    -- 已经是数字 id 了（重跑）：跳过。
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM pg_attribute a
       WHERE a.attrelid = to_regclass(tbl) AND a.attname = 'id' AND a.attnum > 0
         AND format_type(a.atttypid, a.atttypmod) <> 'text');
    -- slug 已被占用就跳过整张表，交给人判断叫什么名字——
    -- 猜错的列名会一路扩散到代码里。
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM pg_attribute
       WHERE attrelid = to_regclass(tbl) AND attname = 'slug' AND attnum > 0);

    EXECUTE format('ALTER TABLE %I RENAME COLUMN id TO slug', tbl);
    final := ARRAY(SELECT CASE WHEN x = 'id' THEN 'slug' ELSE x END FROM unnest(cols) AS x);

    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', tbl, tbl || '_pkey');
    FOREACH col IN ARRAY final LOOP
      EXECUTE format('ALTER TABLE %I ALTER COLUMN %I SET NOT NULL', tbl, col);
    END LOOP;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = to_regclass(tbl) AND conname = tbl || '_key') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I UNIQUE (%s)', tbl, tbl || '_key',
                     (SELECT string_agg(quote_ident(x), ', ') FROM unnest(final) AS x));
    END IF;

    EXECUTE format(
      'ALTER TABLE %I ADD COLUMN id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY', tbl);

    RAISE NOTICE '[096] %：id → slug，新增 id BIGINT 主键（原键 %）',
      tbl, array_to_string(final, ', ');
  END LOOP;
END $$;
