-- 主键改数字：第 2 批（「不改列名」的其余表）。
--
-- 与 093 同一套做法、同一个理由，见 093 的抬头注释。
-- 本批**一个列名都不改**：原主键列叫 book_id / user_id / session_id / name
-- 之类，不占 `id` 这个名字，所以只是
--   ① 原主键降级为 <表名>_key 唯一约束（业务唯一性原样保留）
--   ② 加 id BIGINT GENERATED ALWAYS AS IDENTITY 做主键
-- 现有 SQL 一行都不用动：`WHERE book_id = $1` 照样走唯一索引。
--
-- 唯独 `schema_migration` 不在这一批：它是迁移记账表**自己**，改它的时候
-- 这条迁移正跑在它的事务里，收尾那句 `ON CONFLICT (name)` 还要靠它。
-- 那种自指风险单独放一批，炸也只炸一个。
--
-- 幂等：先判存在再加，`--reapply` 重跑安全。
DO $$
DECLARE
  spec CONSTANT JSONB := '{
    "book_chapter":               ["book_id", "number"],
    "book_prompt_selection":      ["book_id", "slot"],
    "book_prompt_task_selection": ["book_id", "task_id"],
    "book_source_topic":          ["book_id"],
    "book_write_lock":            ["book_id"],
    "workbench_events":           ["book_id", "sequence"],
    "agent_artifact_preview":     ["token_hash"],
    "agent_attachment_segment":   ["attachment_id", "revision", "ordinal"],
    "agent_book":                 ["agent_id", "book_id"],
    "agent_public_event":         ["event_id"],
    "agent_session_event":        ["session_id", "seq"],
    "agent_skill_operation":      ["run_id", "step_key"],
    "agent_workspace_version":    ["workspace_id", "revision"],
    "asset_content":              ["asset_id", "path"],
    "chat_participant":           ["session_id", "agent_ref"],
    "chat_read_state":            ["session_id", "user_id"],
    "deconstruction_asset_origin": ["asset_id", "source_slug"],
    "deconstruction_record_lifecycle": ["slug"],
    "deconstruction_vocabulary_governance_backup": ["migration", "vocabulary_id"],
    "hotboard_board_subscription": ["board_id"],
    "llm_provider":               ["service_key"],
    "membership_snapshot":        ["user_id"],
    "memory_hook":                ["domain", "domain_id", "hook_id"],
    "memory_summary":             ["domain", "domain_id", "chapter"],
    "oauth_handoff":              ["code_hash"],
    "platform_config":            ["key"],
    "play_graph":                 ["world_id", "run_id"],
    "studio_task_snapshots":      ["user_id", "session_id"],
    "tianwang_source":            ["source_id"],
    "tianwang_upload_part":       ["upload_id", "part_number"],
    "tianyan_run":                ["run_id"],
    "tianyan_seed_review":        ["seed_id"],
    "user_asset_subscription":    ["user_id", "asset_id"],
    "user_assistant_book":        ["assistant_id", "book_id"],
    "user_model_config":          ["user_id"],
    "user_preference":            ["user_id", "scope"],
    "workspace_root":             ["domain", "domain_id"]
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

    RAISE NOTICE '[094] % 主键 (%) → id BIGINT', tbl, array_to_string(cols, ', ');
  END LOOP;
END $$;
