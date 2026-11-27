-- 用途是业务元数据，不能改已发布 SKILL.md / 版本哈希 / 订阅。
ALTER TABLE asset ADD COLUMN IF NOT EXISTS catalog_group TEXT NOT NULL DEFAULT '';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='asset'::regclass AND conname='asset_catalog_group_check') THEN
    ALTER TABLE asset ADD CONSTRAINT asset_catalog_group_check CHECK (catalog_group IN ('','strategist','source-team','creation','writing-craft','quality','genre','external','builtin','other'));
  END IF;
END $$;
UPDATE asset SET catalog_group = CASE
  WHEN slug LIKE 'novel-source-%' THEN 'source-team'
  WHEN slug LIKE 'strategist-%' THEN 'strategist'
  WHEN slug LIKE 'creation-%' THEN 'creation'
  WHEN slug LIKE 'golden-%' THEN 'writing-craft'
  WHEN slug IN ('chapter-quality-gate','deslop-zh') THEN 'quality'
  WHEN slug LIKE 'tianmo-%' OR slug LIKE 'genre-%' THEN 'genre'
  WHEN source='external' OR slug LIKE 'novel-%' THEN 'external'
  WHEN source='builtin' THEN 'builtin'
  ELSE 'other' END
WHERE type='skill' AND catalog_group='';

-- 只归一已知实体别名；不改正文、记忆、来源、关系、ID、权重或开放类别。
WITH aliases(alias, kind) AS (VALUES
  ('character','character'),
  ('person','character'),
  ('人物','character'),
  ('角色','character'),
  ('organization','organization'),
  ('组织','organization'),
  ('势力','organization'),
  ('机构','organization'),
  ('faction','faction'),
  ('派系','faction'),
  ('artifact','artifact'),
  ('item','artifact'),
  ('器物','artifact'),
  ('道具','artifact'),
  ('ability','ability'),
  ('能力','ability'),
  ('术法','ability'),
  ('creature','creature'),
  ('生物','creature'),
  ('concept','concept'),
  ('概念','concept'),
  ('location','location'),
  ('地点','location'),
  ('地图','location'),
  ('rule','rule'),
  ('规则','rule'),
  ('event','event'),
  ('事件','event'),
  ('resource','resource'),
  ('资源','resource')), classified AS (
  SELECT a.id, COALESCE(k.kind, btrim(a.kind)) AS explicit_kind, t.kind AS type_kind
  FROM agent a
  LEFT JOIN aliases k ON k.alias=lower(btrim(a.kind))
  LEFT JOIN aliases t ON t.alias=lower(btrim(a.agent_type))
), normalized AS (
  SELECT id, CASE WHEN explicit_kind='character' AND type_kind IS NOT NULL THEN type_kind
    ELSE COALESCE(NULLIF(explicit_kind,''), type_kind, 'character') END AS kind, type_kind FROM classified
)
UPDATE agent a SET kind=n.kind,
  agent_type=CASE WHEN n.type_kind IS NULL THEN a.agent_type
    WHEN n.kind='character' THEN 'supporting'
    WHEN n.kind IN ('organization','faction') THEN 'faction_leader'
    ELSE 'background' END
FROM normalized n WHERE a.id=n.id AND (a.kind IS DISTINCT FROM n.kind OR n.type_kind IS NOT NULL);
