-- 技能进库 + 「谁订阅了什么」。
--
-- ── 原来是什么样 ──
--
-- 59 个技能全在 `.skoob/skills/` 的文件系统里：所有用户共用同一套，换台机器
-- 什么都没有，一个人装的技能所有人都会看到。后端 /api/v1/skills 有完整 CRUD，
-- 存储却还是文件。
--
-- ── 为什么不是给技能表加 owner_user_id ──
--
-- `owner_user_id` 表达的是「谁造的」，订阅表达的是「谁在用」。这是两件事：
-- 技能由 A 创建，B 和 C 各自订阅。加字段只能表达前者，而且一旦加了就没法
-- 共享——一个技能只能属于一个人，平台内置的那 59 个就无处安放。
--
-- ── 为什么复用 asset 而不是新建一张「能力总表」 ──
--
-- asset 已经就是那张总表：type ∈ (book, genre, agent, setting, team)，
-- 带 slug/title/creator/visibility/review_status/blob_key/version。技能是
-- 第六种类型，加进去即可。
--
-- 好处是订阅表只要挂一个**真外键**，不用「type + target_id」那种多态：
--   · 资产删了订阅自动级联，不会留孤儿行
--   · 「我订阅的全部能力」一次 join 查完，不用按类型分别 join 不同的表
--   · 以后再加一种能力，改 asset 的 CHECK 就行，订阅表不动

-- ① 技能成为新的资产类型。
--
-- ⚠️ CHECK 与 TS 的 AssetType 必须一起改：违反 CHECK 的写入会被 query() 的
--    降级吞掉，表现是「登记成功但一行没进」（book_catalog 上真出过这事）。
--
-- ⚠️ 'author' 是**补记**的，不是这次新加的。
--
--    线上库的 asset_type_check 里已经有它、并且有 93 行 type='author' 的数据
--    （作家档案：辰东、唐家三少…），但仓库里**没有任何一个迁移或一行代码**
--    写过它——约束是直接在库上改的，迁移没跟上。
--
--    这次不写进来的话，这条 ALTER 会把那 93 行判为非法：迁移直接失败
--    （实测就是这么发现的）。所以照实补上，让文件与线上重新对齐。
--    以后再改类型请走迁移，别直接动库——线上和仓库一旦分叉，下一个人只会在
--    迁移失败时才发现。
--
-- ⚠️ 不能裸写 DROP + ADD。
--
--    两句之间有一个空窗：并发跑迁移时（测试用 vitest 多 worker，每个都会进
--    globalSetup）一个刚 DROP、另一个正在 ADD 校验，就报「check constraint
--    is violated by some row」——而数据其实完全合法。实测就是这么挂的：
--    单条能跑，整套并发跑必炸。
--
--    先判存在再改：已经是新定义就整段跳过，谁也不 DROP，空窗消失。
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'asset'::regclass
       AND conname = 'asset_type_check'
       AND pg_get_constraintdef(oid) LIKE '%skill%'
  ) THEN
    ALTER TABLE asset DROP CONSTRAINT IF EXISTS asset_type_check;
    ALTER TABLE asset ADD CONSTRAINT asset_type_check
      CHECK (type IN ('book','genre','agent','setting','team','author','skill'));
  END IF;
END $$;

-- ② 资产的文本内容。
--
-- 技能是几 KB 到几百 KB 的纯文本（SKILL.md 加可选的 references/*）。
-- 不走对象存储的 blob_key：那样没配 MinIO 就用不了技能，而技能是核心功能，
-- 不该依赖一个可选组件。大件（拆书母本、资产包）仍然走 blob_key，这里只装
-- 「小到可以直接放进库、且必须随时读得到」的东西。
--
-- path 允许一个资产带多份文件（SKILL.md + references/xxx.md）。
CREATE TABLE IF NOT EXISTS asset_content (
  asset_id   BIGINT NOT NULL REFERENCES asset(id) ON DELETE CASCADE,
  -- 资产内的相对路径，如 'SKILL.md'、'references/tomato.md'
  path       TEXT NOT NULL,
  content    TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_id, path)
);

-- ③ 用户订阅了哪些能力。
--
-- 一张表管全部类型——类型在 asset 上，这里不重复记。
CREATE TABLE IF NOT EXISTS user_asset_subscription (
  -- sub2api 的用户 id。跨库不建外键，与 asset.creator_user_id 同一口径。
  user_id       TEXT NOT NULL,
  asset_id      BIGINT NOT NULL REFERENCES asset(id) ON DELETE CASCADE,
  -- builtin=平台默认给的；user=自己装的；purchased=买/订阅来的。
  -- 记来源是为了能回答「这是我自己装的还是系统塞的」——退订平台默认与
  -- 退订自己装的，产品含义不一样。
  source        TEXT NOT NULL DEFAULT 'user'
                  CHECK (source IN ('builtin','user','purchased')),
  -- 订阅了但暂时关掉。删行表示「不要了」，enabled=false 表示「留着先不用」。
  enabled       BOOLEAN NOT NULL DEFAULT true,
  subscribed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, asset_id)
);

CREATE INDEX IF NOT EXISTS user_asset_subscription_user_idx
  ON user_asset_subscription (user_id) WHERE enabled;
-- 反查「这个能力有多少人在用」——创作者收益与热度都要它。
CREATE INDEX IF NOT EXISTS user_asset_subscription_asset_idx
  ON user_asset_subscription (asset_id);
