-- Skill use domain, commercial scene and media presentation are separate business metadata.
-- Preserve original files, package hashes, IDs, versions and subscriptions.
ALTER TABLE asset ADD COLUMN IF NOT EXISTS creation_domains TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE asset ADD COLUMN IF NOT EXISTS application_scenes TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE asset ADD COLUMN IF NOT EXISTS presentation JSONB NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS asset_skill_creation_domains_idx ON asset USING gin(creation_domains) WHERE type='skill';
CREATE INDEX IF NOT EXISTS asset_skill_application_scenes_idx ON asset USING gin(application_scenes) WHERE type='skill';
-- Exact audited legacy novel skills, not every current/future creation or genre method.
UPDATE asset SET creation_domains=ARRAY['novel']::text[]
 WHERE type='skill' AND cardinality(creation_domains)=0
 AND (slug LIKE 'novel-source-%' OR slug IN (
   'creation-chapter-plan',
   'creation-chapter-write',
   'creation-character',
   'creation-orchestration',
   'creation-outline',
   'creation-title-synopsis',
   'creation-worldview',
   'genre-apocalypse-survival',
   'genre-broken-engagement',
   'genre-business-building',
   'genre-classic-xianxia',
   'genre-cozy',
   'genre-cultivation',
   'genre-dungeon-core',
   'genre-face-slapping',
   'genre-farming-flow',
   'genre-game-esports',
   'genre-healing-daily',
   'genre-history-kingdom',
   'genre-history-rebirth',
   'genre-horror',
   'genre-invincible-flow',
   'genre-isekai',
   'genre-kehuan-future',
   'genre-light-comedy',
   'genre-lingyi-modern',
   'genre-litrpg',
   'genre-mecha-scifi',
   'genre-mortal-cultivation',
   'genre-other',
   'genre-progression',
   'genre-rebirth-urban',
   'genre-romance-palace',
   'genre-romance-sweet',
   'genre-romantasy',
   'genre-sci-fi',
   'genre-shenhao-flow',
   'genre-simulator-flow',
   'genre-system-apocalypse',
   'genre-system-flow',
   'genre-tower-climber',
   'genre-urban',
   'genre-urban-comedy',
   'genre-urban-power',
   'genre-waste-comeback',
   'genre-weird-mystery',
   'genre-wuxia-martial',
   'genre-wuxia-traditional',
   'genre-xianxia',
   'genre-xianxia-sect',
   'genre-xuanhuan',
   'genre-无限流',
   'golden-first-chapter',
   'golden-three-chapters',
   'tianmo-multiverse',
   'tianmo-urban-martial',
   'tianmo-weird-cosmic-horror',
   'tianmo-xianxia',
   'creation-chapter-outline',
   'longform-writing',
   'chapter-quality-gate',
   'deslop-zh'
 ));
UPDATE asset SET creation_domains=ARRAY['interactive_fiction']::text[]
 WHERE type='skill' AND cardinality(creation_domains)=0
 AND slug IN ('open-world-play','interactive-film-authoring');
