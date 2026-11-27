-- 模板户口表（老板 2026-10-09 定案 v3）：分身、流派向天王模板的 book_catalog 对齐，
-- 一类一张户口表；book_catalog 保持拆书域专用不塞非书行。
--
-- 三张表各管一件事：
--   - agent_catalog：分身户口——状态机 + 悬赏 + 投稿人 + 审核回执。9 个设定壳
--     （红尘众生等）以 not_started 挂 ¥1 悬赏征稿（老板定价：拆书成本高 ¥5、投稿 ¥1）；
--     10 个角色原型正文就绪记 ready。状态管"内容活到哪一步"，"哪一版可用发布"
--     仍由 template_resource_revision 单独记账，不重复。
--   - genre_catalog：流派户口——45 个 md 文件与 asset(type='genre') 行一一对应，
--     以 asset 行回填；此后 /genres 读表，md 归档为种子，新增流派=插一行。
--   - genre_asset_link：流派↔分身映射（多对多，黑暗流→黑暗主角式的联动）。
--
-- 同迁移顺带执行九条设定类的定名改名（已与老板逐条确认；本地库 2026-10-09 已手工改过，
-- 重复执行等值无害），生产发版随迁移自动生效。
-- 全库规矩：无外键、无 JOIN，跨表按 ID 应用层关联；主键一律 bigint。
-- 三张表共用 book_catalog_id_seq 取号：跨表 id 天然不撞，后台统一列表用
-- 「类型编码 1/2/3 + id」即全局唯一（类型编码在应用层做枚举映射）。

-- ── 一、九条设定类定名（等值幂等）────────────────────────────────────
UPDATE asset SET title='红尘众生' WHERE type='agent' AND slug='person';
UPDATE asset SET title='天庭仙班' WHERE type='agent' AND slug='deity';
UPDATE asset SET title='山河秘境' WHERE type='agent' AND slug='location';
UPDATE asset SET title='百鬼夜行' WHERE type='agent' AND slug='creature';
UPDATE asset SET title='庙堂江湖' WHERE type='agent' AND slug='faction';
UPDATE asset SET title='神通秘术' WHERE type='agent' AND slug='ability';
UPDATE asset SET title='神兵利器' WHERE type='agent' AND slug='artifact';
UPDATE asset SET title='天道气运' WHERE type='agent' AND slug='concept';
UPDATE asset SET title='三教九流' WHERE type='agent' AND slug='profession';

-- ── 二、分身户口表 ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS agent_catalog (
  id bigint PRIMARY KEY DEFAULT nextval('book_catalog_id_seq'),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  -- role=角色原型（热血主角这种），setting=设定类（红尘众生这种）
  kind text NOT NULL CHECK (kind IN ('role','setting')),
  category_slug text,
  summary text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}',
  -- 内容生命周期：not_started 无正文 → contributing 有人投稿处理中 → reviewing 待审
  -- → ready 正文就绪 / failed。审核机制老板尚未拍板，reviewing 的进入条件先空着，
  -- 策略口子见 studio 的 template-reward-strategy。
  status text NOT NULL DEFAULT 'not_started'
    CHECK (status IN ('not_started','contributing','reviewing','ready','failed')),
  bounty_amount numeric NOT NULL DEFAULT 0,
  contributed_by text,
  contributed_at timestamptz,
  audit_report jsonb,
  asset_id bigint,
  graph_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_catalog_status_idx ON agent_catalog(status);
CREATE INDEX IF NOT EXISTS agent_catalog_asset_idx ON agent_catalog(asset_id);

-- 回填：10 个角色原型正文就绪；9 个设定壳 not_started 挂 ¥1 征稿悬赏。
-- 角色/设定按 slug 判定（角色原型带 agent- 前缀）；正文是否就绪看 asset_content
-- 有没有非空 ARCHETYPE.md，不硬编码 id 段。
INSERT INTO agent_catalog (slug, name, kind, category_slug, summary, tags, status, bounty_amount, asset_id, graph_id)
SELECT a.slug, a.title,
       CASE WHEN a.slug LIKE 'agent-%' THEN 'role' ELSE 'setting' END,
       a.category_slug, COALESCE(a.summary,''), COALESCE(a.tags,'{}'),
       CASE WHEN EXISTS (SELECT 1 FROM asset_content c WHERE c.asset_id=a.id AND c.path='ARCHETYPE.md' AND length(c.content)>0)
            THEN 'ready' ELSE 'not_started' END,
       CASE WHEN EXISTS (SELECT 1 FROM asset_content c WHERE c.asset_id=a.id AND c.path='ARCHETYPE.md' AND length(c.content)>0)
            THEN 0 ELSE 1 END,
       a.id, a.graph_id
  FROM asset a WHERE a.type='agent'
ON CONFLICT (slug) DO NOTHING;

-- ── 三、流派户口表 ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS genre_catalog (
  id bigint PRIMARY KEY DEFAULT nextval('book_catalog_id_seq'),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}',
  position integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','draft','retired')),
  contributed_by text,
  asset_id bigint,
  graph_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS genre_catalog_status_idx ON genre_catalog(status);

-- 回填：45 个流派按 asset 行入表；position 先按 id 序排，后续后台可调。
INSERT INTO genre_catalog (slug, name, description, tags, position, status, asset_id, graph_id)
SELECT a.slug, a.title, COALESCE(a.summary,''), COALESCE(a.tags,'{}'),
       row_number() OVER (ORDER BY a.id), 'active', a.id, a.graph_id
  FROM asset a WHERE a.type='genre'
ON CONFLICT (slug) DO NOTHING;

-- ── 四、流派↔分身映射 ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS genre_asset_link (
  id bigint PRIMARY KEY DEFAULT nextval('book_catalog_id_seq'),
  genre_id bigint NOT NULL,
  asset_id bigint NOT NULL,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (genre_id, asset_id)
);
CREATE INDEX IF NOT EXISTS genre_asset_link_asset_idx ON genre_asset_link(asset_id);

-- 种子映射（多对多）：标量子查询逐格取 id，保持单表查无 JOIN。
INSERT INTO genre_asset_link (genre_id, asset_id, position)
SELECT (SELECT g.id FROM genre_catalog g WHERE g.slug=m.genre_slug),
       (SELECT a.id FROM asset a WHERE a.type='agent' AND a.slug=m.agent_slug),
       m.pos
  FROM (VALUES
    ('progression','agent-protagonist',1),
    ('waste-comeback','agent-protagonist',2),
    ('invincible-flow','agent-protagonist',3),
    ('weird-mystery','agent-dark',1),
    ('horror','agent-dark',2),
    ('lingyi-modern','agent-dark',3),
    ('mortal-cultivation','agent-mentor',1),
    ('xianxia-sect','agent-mentor',2),
    ('无限流','agent-rival',1),
    ('tower-climber','agent-rival',2),
    ('face-slapping','agent-rival',3),
    ('romance-sweet','agent-love',1),
    ('romantasy','agent-love',2),
    ('romance-palace','agent-love',3),
    ('horror','agent-villain',1),
    ('weird-mystery','agent-villain',2),
    ('light-comedy','agent-comic',1),
    ('urban-comedy','agent-comic',2),
    ('cozy','agent-comic',3),
    ('cozy','agent-mascot',1),
    ('healing-daily','agent-mascot',2),
    ('farming-flow','agent-mascot',3),
    ('history-kingdom','agent-leader',1),
    ('xianxia-sect','agent-leader',2),
    ('romance-palace','agent-leader',3),
    ('无限流','agent-trickster',1),
    ('lingyi-modern','agent-trickster',2),
    ('history-kingdom','agent-trickster',3),
    ('xianxia','deity',1),
    ('classic-xianxia','deity',2),
    ('xuanhuan','deity',3),
    ('horror','creature',1),
    ('lingyi-modern','creature',2),
    ('weird-mystery','creature',3),
    ('xuanhuan','location',1),
    ('classic-xianxia','location',2),
    ('history-kingdom','faction',1),
    ('wuxia-martial','faction',2),
    ('xianxia','ability',1),
    ('xuanhuan','ability',2),
    ('wuxia-traditional','artifact',1),
    ('xuanhuan','artifact',2),
    ('xuanhuan','concept',1),
    ('mortal-cultivation','concept',2),
    ('urban','profession',1),
    ('other','profession',2)
  ) AS m(genre_slug, agent_slug, pos)
WHERE (SELECT g.id FROM genre_catalog g WHERE g.slug=m.genre_slug) IS NOT NULL
  AND (SELECT a.id FROM asset a WHERE a.type='agent' AND a.slug=m.agent_slug) IS NOT NULL
ON CONFLICT (genre_id, asset_id) DO NOTHING;
