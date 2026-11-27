-- 统一资产体系（用户裁决 2026-09-09）：asset 是唯一注册表，提示词模板与生成策略并入。
-- 1) 主表加分类与来源列；2) 放开类型约束；3) 两座孤岛表的数据迁入 asset + asset_content。
ALTER TABLE asset ADD COLUMN IF NOT EXISTS subtype TEXT NOT NULL DEFAULT '';
ALTER TABLE asset ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'user';

ALTER TABLE asset DROP CONSTRAINT IF EXISTS asset_type_check;
ALTER TABLE asset ADD CONSTRAINT asset_type_check
  CHECK (type IN ('book','genre','agent','setting','team','author','skill','prompt_template','strategy'));

-- 提示词模板 → asset(type='prompt_template', subtype=原 kind)，正文进 asset_content('template.md')
INSERT INTO asset (type, slug, title, subtype, source, visibility, review_status, summary)
SELECT 'prompt_template', p.id, p.name, p.kind, 'builtin', 'public', 'approved', '脑洞卡提示词模板'
  FROM prompt_template p
 WHERE NOT EXISTS (SELECT 1 FROM asset a WHERE a.type = 'prompt_template' AND a.slug = p.id);

INSERT INTO asset_content (asset_id, path, content)
SELECT a.id, 'template.md', p.content
  FROM prompt_template p
  JOIN asset a ON a.type = 'prompt_template' AND a.slug = p.id
 WHERE NOT EXISTS (SELECT 1 FROM asset_content c WHERE c.asset_id = a.id AND c.path = 'template.md');

-- 生成策略 → asset(type='strategy', subtype='brainstorm')，结构化字段进 asset_content('strategy.json')
INSERT INTO asset (type, slug, title, subtype, source, visibility, review_status, summary)
SELECT 'strategy', b.id, b.label, 'brainstorm', 'builtin', 'public', 'approved', '脑洞生成策略'
  FROM brainstorm_strategy b
 WHERE NOT EXISTS (SELECT 1 FROM asset a WHERE a.type = 'strategy' AND a.slug = b.id);

INSERT INTO asset_content (asset_id, path, content)
SELECT a.id, 'strategy.json',
       json_build_object('focus', b.focus, 'hook', b.hook,
                         'synopsisStyle', b.synopsis_style,
                         'artStyle', b.art_style,
                         'imagePrompt', b.image_prompt)::text
  FROM brainstorm_strategy b
  JOIN asset a ON a.type = 'strategy' AND a.slug = b.id
 WHERE NOT EXISTS (SELECT 1 FROM asset_content c WHERE c.asset_id = a.id AND c.path = 'strategy.json');
