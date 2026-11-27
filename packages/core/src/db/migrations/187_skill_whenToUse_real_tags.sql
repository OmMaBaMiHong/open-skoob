-- 技能库一句话能力标签固化（2026-10-29 用户裁决）：
-- skill-manifest.ts 曾用 `创作长篇小说的${步骤名}阶段` 模板拼接 whenToUse，
-- 存量 asset_content SKILL.md frontmatter 里全是这句空话。加号「技能」面板副标题
-- 读 whenToUse（loadStudioSkills: declaration.whenToUse ?? description），必须
-- 换成每个 Skill 真实提供的能力——文案与 SKILL.md frontmatter 同句（md 为事实源，
-- 本迁移只修存量行，新环境由 frontmatter 直接生效）。
--
-- 无外键、无 JOIN：标量子查询定位 asset_id，逐 slug 一条 UPDATE，等值幂等。

UPDATE asset_content SET content = replace(content,
  'whenToUse: 创作长篇小说的世界观设定阶段',
  'whenToUse: 建世界规则底座：力量体系、势力冲突、世界规则、主角种子，每条设定写清机制、代价、反制与剧情呈现')
WHERE path='SKILL.md'
  AND asset_id IN (SELECT id FROM asset WHERE slug='creation-worldview');

UPDATE asset_content SET content = replace(content,
  'whenToUse: 创作长篇小说的书名与简介阶段',
  'whenToUse: 一次出书名候选与简介：书名直接兑现机制或收益反差，简介按困境、触发、收益、悬念写成钩子文案')
WHERE path='SKILL.md'
  AND asset_id IN (SELECT id FROM asset WHERE slug='creation-title-synopsis');

UPDATE asset_content SET content = replace(content,
  'whenToUse: 创作长篇小说的全书大纲阶段',
  'whenToUse: 把世界观展开成全书总纲：每卷舞台、事件与承接、伏笔池与实体登记，只做骨架不逐章展开')
WHERE path='SKILL.md'
  AND asset_id IN (SELECT id FROM asset WHERE slug='creation-outline');

UPDATE asset_content SET content = replace(content,
  'whenToUse: 创作长篇小说的角色设计阶段',
  'whenToUse: 三层反差人设加关系功能设计，主角另建深档案：决策算法、能力演化、关系反转、阶段轨迹，支撑数百章连写')
WHERE path='SKILL.md'
  AND asset_id IN (SELECT id FROM asset WHERE slug='creation-character');

UPDATE asset_content SET content = replace(content,
  'whenToUse: 创作长篇小说的卷与循环规划阶段',
  'whenToUse: 只展开当前卷：拆成小循环并逐章出目录摘要，每章带章名与因果，一轮10-15章，供正文顺序消费')
WHERE path='SKILL.md'
  AND asset_id IN (SELECT id FROM asset WHERE slug='creation-chapter-plan');

UPDATE asset_content SET content = replace(content,
  'whenToUse: 创作长篇小说的章节正文阶段',
  'whenToUse: 按章纲写正文：黄金一句开篇、心理活动五部分贯穿全章、对手不写内心、每章必写大篇幅复盘，口语化去AI味')
WHERE path='SKILL.md'
  AND asset_id IN (SELECT id FROM asset WHERE slug='creation-chapter-write');

UPDATE asset_content SET content = replace(content,
  'whenToUse: 创作编排装配校验与结构参考',
  'whenToUse: 创作链最高层协议：六步交接契约、Markdown原件与JSON索引与图谱事实分工、OASIS写前预演、断点按digest校验恢复')
WHERE path='SKILL.md'
  AND asset_id IN (SELECT id FROM asset WHERE slug='creation-orchestration');
