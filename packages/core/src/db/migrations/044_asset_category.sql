-- 分类模板表 + asset 分类/图谱关联字段。
--
-- ① asset_category：分类的定义源入库。前端硬编码的智能体九类、流派十大类
--    全部搬进来，新增/改分类=改库，不再随发版走。
-- ② asset.category_slug：资产业务分类，引用 asset_category(kind, slug)。
-- ③ asset.graph_id：资产与图数据库的关联（Graph 命名空间约定 = slug）。
--    模板书已与 Neo4j SourceBook slug 对齐；流派等图实体后续从 PG 对齐。
CREATE TABLE IF NOT EXISTS asset_category (
  id         BIGSERIAL PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('agent', 'genre')),
  slug       TEXT NOT NULL,
  name       TEXT NOT NULL,
  emoji      TEXT NOT NULL DEFAULT '',
  tone       TEXT NOT NULL DEFAULT '',
  behavior   TEXT NOT NULL DEFAULT '',
  weight     INTEGER NOT NULL DEFAULT 0,
  position   INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (kind, slug)
);

ALTER TABLE asset ADD COLUMN IF NOT EXISTS category_slug TEXT;
ALTER TABLE asset ADD COLUMN IF NOT EXISTS graph_id TEXT;
CREATE INDEX IF NOT EXISTS asset_category_slug_idx ON asset (category_slug);
CREATE INDEX IF NOT EXISTS asset_graph_id_idx ON asset (graph_id);

-- 种子：智能体九类（定义与前端 types/experts.ts 一致，库为源）
INSERT INTO asset_category (kind, slug, name, emoji, tone, behavior, weight, position) VALUES
  ('agent', 'protagonist',    '主角型',      '🐕', 'lead',       '主动行动、带动舆论', 99, 1),
  ('agent', 'antagonist',     '反派/对立型', '🌑', 'foe',        '压制主角、操纵舆论', 90, 2),
  ('agent', 'faction_leader', '势力代表型',  '🏢', 'faction',    '官方口径、资源动员', 80, 3),
  ('agent', 'ally_mentor',    '盟友/导师型', '🛡', 'ally',       '支持主角、信息供给', 70, 4),
  ('agent', 'media',          '媒体/播报型', '🗞', 'media',      '报道、放大事件', 60, 5),
  ('agent', 'specialist',     '特殊能力型',  '⚔️', 'specialist', '展现能力、卷入冲突', 60, 6),
  ('agent', 'supporting',     '配角型',      '👥', 'side',       '参与非主导', 55, 7),
  ('agent', 'background',     '背景/器物型', '🔧', 'prop',       '低存在感、被卷入才表态', 20, 8),
  ('agent', 'public',         '舆情主体型',  '👤', 'public',     '围观、表态、跟风', 15, 9)
ON CONFLICT (kind, slug) DO NOTHING;

-- 种子：流派十大类（与前端 GENRE_CATEGORY_LABELS 一致）
INSERT INTO asset_category (kind, slug, name, position) VALUES
  ('genre', 'fantasy',      '脑洞流',   1),
  ('genre', 'cultivation',  '修仙修真', 2),
  ('genre', 'urban',        '都市',     3),
  ('genre', 'scifi',        '科幻',     4),
  ('genre', 'suspense',     '悬疑惊悚', 5),
  ('genre', 'romance',      '言情',     6),
  ('genre', 'history',      '历史',     7),
  ('genre', 'game',         '游戏电竞', 8),
  ('genre', 'business',     '商战职场', 9),
  ('genre', 'experimental', '实验流派', 10)
ON CONFLICT (kind, slug) DO NOTHING;
