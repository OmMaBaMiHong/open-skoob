-- 平台内置资产（creator_user_id IS NULL）的唯一性。
--
-- ── 这是个已经存在的坑，不是这次引入的 ──
--
-- asset 上有 `UNIQUE (type, slug, creator_user_id)`。但 SQL 里 **NULL 不等于
-- NULL**，所以这条约束对 creator_user_id IS NULL 的行**根本不生效**：
-- 平台内置的东西（技能、流派、作家档案…）每写一次就多一份，
-- `ON CONFLICT (type, slug, creator_user_id) DO UPDATE` 也永远命中不了。
--
-- 实测：技能种子脚本跑第二遍，59 个变成 118 个。
--
-- 补一个**部分唯一索引**专门管这批行；用户自己的资产仍由原来那条约束管。

-- 先清掉已经重复的：同一 (type, slug) 只留最早那条，把内容与订阅并过去。
WITH ranked AS (
  SELECT id, type, slug,
         row_number() OVER (PARTITION BY type, slug ORDER BY id) AS rn,
         first_value(id) OVER (PARTITION BY type, slug ORDER BY id) AS keep_id
    FROM asset
   WHERE creator_user_id IS NULL
),
dups AS (SELECT id, keep_id FROM ranked WHERE rn > 1)
-- 订阅指向重复行的，改指到保留的那条（去重后可能撞主键，冲突就丢掉）
, moved AS (
  UPDATE user_asset_subscription s
     SET asset_id = d.keep_id
    FROM dups d
   WHERE s.asset_id = d.id
     AND NOT EXISTS (
       SELECT 1 FROM user_asset_subscription t
        WHERE t.user_id = s.user_id AND t.asset_id = d.keep_id
     )
  RETURNING 1
)
DELETE FROM asset a USING dups d WHERE a.id = d.id;

-- 内容表随 asset 级联删，不用单独清。

CREATE UNIQUE INDEX IF NOT EXISTS asset_platform_slug_uniq
  ON asset (type, slug) WHERE creator_user_id IS NULL;
