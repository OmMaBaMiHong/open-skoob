-- 模板户口治理收尾：九个设定壳的展示简介同步定名后的新名字。
--
-- 迁移 140 只改了 asset.title / agent_catalog.name，卡片描述（summary）里仍带
-- 旧称（"创建神祇/仙佛类角色…"），前端会把旧词重新展示出来。这里 asset 与
-- agent_catalog 两层同步改为新描述（户口表是展示事实源，asset 层同步防止
-- 其他消费方——图谱同步、后台——把旧词带回来）。
UPDATE asset SET summary='凡尘人物底稿：名字、立场、背景与关系网，从路人甲到关键配角随取随用。'
  WHERE type='agent' AND slug='person';
UPDATE asset SET summary='仙佛神祇底稿：尊号、神职、权柄与忌讳，从大罗金仙到山野淫祠。'
  WHERE type='agent' AND slug='deity';
UPDATE asset SET summary='地点事件底稿：城池、秘境、遗迹的样貌，与在此发生的关键事件。'
  WHERE type='agent' AND slug='location';
UPDATE asset SET summary='鬼妖怪谈底稿：妖物、鬼物与怪谈的形貌、习性和破绽。'
  WHERE type='agent' AND slug='creature';
UPDATE asset SET summary='势力机构底稿：朝堂、门派、帮会的层级、利益与手腕。'
  WHERE type='agent' AND slug='faction';
UPDATE asset SET summary='能力术法底稿：功法、神通、传承的品阶、代价与限制。'
  WHERE type='agent' AND slug='ability';
UPDATE asset SET summary='物品武器底稿：神兵、丹药、封印物的来历、能力与认主条件。'
  WHERE type='agent' AND slug='artifact';
UPDATE asset SET summary='概念神话底稿：天道、气运、预言这些世界规则的运转方式。'
  WHERE type='agent' AND slug='concept';
UPDATE asset SET summary='职业序列底稿：三教九流的行规、手段与晋升之路。'
  WHERE type='agent' AND slug='profession';

UPDATE agent_catalog SET summary='凡尘人物底稿：名字、立场、背景与关系网，从路人甲到关键配角随取随用。', updated_at=now() WHERE slug='person';
UPDATE agent_catalog SET summary='仙佛神祇底稿：尊号、神职、权柄与忌讳，从大罗金仙到山野淫祠。', updated_at=now() WHERE slug='deity';
UPDATE agent_catalog SET summary='地点事件底稿：城池、秘境、遗迹的样貌，与在此发生的关键事件。', updated_at=now() WHERE slug='location';
UPDATE agent_catalog SET summary='鬼妖怪谈底稿：妖物、鬼物与怪谈的形貌、习性和破绽。', updated_at=now() WHERE slug='creature';
UPDATE agent_catalog SET summary='势力机构底稿：朝堂、门派、帮会的层级、利益与手腕。', updated_at=now() WHERE slug='faction';
UPDATE agent_catalog SET summary='能力术法底稿：功法、神通、传承的品阶、代价与限制。', updated_at=now() WHERE slug='ability';
UPDATE agent_catalog SET summary='物品武器底稿：神兵、丹药、封印物的来历、能力与认主条件。', updated_at=now() WHERE slug='artifact';
UPDATE agent_catalog SET summary='概念神话底稿：天道、气运、预言这些世界规则的运转方式。', updated_at=now() WHERE slug='concept';
UPDATE agent_catalog SET summary='职业序列底稿：三教九流的行规、手段与晋升之路。', updated_at=now() WHERE slug='profession';
