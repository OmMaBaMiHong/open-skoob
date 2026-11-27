-- 技能副标题真实化第二轮（2026-10-29 用户裁决：副标题=这一项本身是什么，标签化，禁模板）：
-- 一、45 个流派技能（genre-*）：whenToUse 从「需要XX流派的设定、世界观与爽点结构时引用。」
--     模板句换成该流派 md 的真实定义句（与 packages/core/genres 同源）；asset.summary
--     从「流派设定:XX(平台能力库下载)」换成同一句。md 为事实源，本迁移只修存量行。
-- 二、novel-source 拆书技能：专家团面板副标题从写死通用句换成书自己的流派+章数。
-- 幂等：全部按旧串等值替换/带条件更新。
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要末世生存流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 食物、安全、信任和基地秩序构成长线压力。核心是“活下去”的每一步都要做取舍——救这个人就没粮食喂那个人，建了高墙就没人出去找物资。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-apocalypse-survival');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:末世生存(平台能力库下载)"', 'description: 资源危机 · 食物、安全、信任和基地秩序构成长线压力。核心是“活下去”的每一步都要做取舍——救这个人就没粮食喂那个人，建了高墙就没人出去找物资。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-apocalypse-survival');
UPDATE asset SET summary='食物、安全、信任和基地秩序构成长线压力。核心是“活下去”的每一步都要做取舍——救这个人就没粮食喂那个人，建了高墙就没人出去找物资。' WHERE slug='genre-apocalypse-survival' AND summary='流派设定:末世生存(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要退婚流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 退婚、弃约或当众否定制造尊严缺口，后续用实力和身份反向兑现。核心是“三年之约”——给出一个可验证的时间表和翻盘目标。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-broken-engagement');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:退婚流(平台能力库下载)"', 'description: 尊严反弹 · 退婚、弃约或当众否定制造尊严缺口，后续用实力和身份反向兑现。核心是“三年之约”——给出一个可验证的时间表和翻盘目标。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-broken-engagement');
UPDATE asset SET summary='退婚、弃约或当众否定制造尊严缺口，后续用实力和身份反向兑现。核心是“三年之约”——给出一个可验证的时间表和翻盘目标。' WHERE slug='genre-broken-engagement' AND summary='流派设定:退婚流(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要经营建设流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 产业、门店、门派、公司或城镇不断扩张。爽点来自规模增长、效率优化和市场碾压。核心是“从小店到帝国”的滚雪球效应。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-business-building');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:经营建设流(平台能力库下载)"', 'description: 产业滚雪球 · 产业、门店、门派、公司或城镇不断扩张。爽点来自规模增长、效率优化和市场碾压。核心是“从小店到帝国”的滚雪球效应。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-business-building');
UPDATE asset SET summary='产业、门店、门派、公司或城镇不断扩张。爽点来自规模增长、效率优化和市场碾压。核心是“从小店到帝国”的滚雪球效应。' WHERE slug='genre-business-building' AND summary='流派设定:经营建设流(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要传统仙侠流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 以修仙体系为骨架，围绕修炼、斗法、寻宝、悟道展开。核心是“道”的追求和“劫”的考验，强调因果、天命和心性成长。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-classic-xianxia');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:传统仙侠(平台能力库下载)"', 'description: 问道求仙 · 以修仙体系为骨架，围绕修炼、斗法、寻宝、悟道展开。核心是“道”的追求和“劫”的考验，强调因果、天命和心性成长。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-classic-xianxia');
UPDATE asset SET summary='以修仙体系为骨架，围绕修炼、斗法、寻宝、悟道展开。核心是“道”的追求和“劫”的考验，强调因果、天命和心性成长。' WHERE slug='genre-classic-xianxia' AND summary='流派设定:传统仙侠(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要温馨奇幻流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 慢节奏治愈：社群羁绊与小确幸驱动成长，冲突靠沟通、手艺与共同体化解，章尾柔和收束不留悬崖钩子')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-cozy');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:温馨奇幻(平台能力库下载)"', 'description: 温柔治愈 · 慢节奏治愈：社群羁绊与小确幸驱动成长，冲突靠沟通、手艺与共同体化解，章尾柔和收束不留悬崖钩子')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-cozy');
UPDATE asset SET summary='慢节奏治愈：社群羁绊与小确幸驱动成长，冲突靠沟通、手艺与共同体化解，章尾柔和收束不留悬崖钩子' WHERE slug='genre-cozy' AND summary='流派设定:温馨奇幻(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要西式修仙流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 苦修挣升阶：训练与实战喂养分段突破，每阶蜕变都付劳动与牺牲，长平台期配高潮突破')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-cultivation');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:西式修仙(平台能力库下载)"', 'description: 西式苦修 · 苦修挣升阶：训练与实战喂养分段突破，每阶蜕变都付劳动与牺牲，长平台期配高潮突破')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-cultivation');
UPDATE asset SET summary='苦修挣升阶：训练与实战喂养分段突破，每阶蜕变都付劳动与牺牲，长平台期配高潮突破' WHERE slug='genre-cultivation' AND summary='流派设定:西式修仙(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要地城核心流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 扮演地城本体逐屋扩张：陷阱魔物皆是战略抉择，地城视角与冒险者视角交替推进')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-dungeon-core');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:地城核心(平台能力库下载)"', 'description: 地城营造 · 扮演地城本体逐屋扩张：陷阱魔物皆是战略抉择，地城视角与冒险者视角交替推进')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-dungeon-core');
UPDATE asset SET summary='扮演地城本体逐屋扩张：陷阱魔物皆是战略抉择，地城视角与冒险者视角交替推进' WHERE slug='genre-dungeon-core' AND summary='流派设定:地城核心(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要打脸爽文流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 先让误判和压迫充分成立，再用证据、实力或资源当众翻盘。核心是“打脸要公开、递进、可证明”——越多人看到，越有层级，越有实物证据，越爽。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-face-slapping');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:打脸爽文(平台能力库下载)"', 'description: 公开兑现 · 先让误判和压迫充分成立，再用证据、实力或资源当众翻盘。核心是“打脸要公开、递进、可证明”——越多人看到，越有层级，越有实物证据，越爽。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-face-slapping');
UPDATE asset SET summary='先让误判和压迫充分成立，再用证据、实力或资源当众翻盘。核心是“打脸要公开、递进、可证明”——越多人看到，越有层级，越有实物证据，越爽。' WHERE slug='genre-face-slapping' AND summary='流派设定:打脸爽文(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要种田流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 围绕资源、地盘、组织、技术树积累成就感。核心是“从无到有”的建设满足——开荒种地、建城立派、从一亩三分地到商业帝国。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-farming-flow');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:种田流(平台能力库下载)"', 'description: 建设经营 · 围绕资源、地盘、组织、技术树积累成就感。核心是“从无到有”的建设满足——开荒种地、建城立派、从一亩三分地到商业帝国。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-farming-flow');
UPDATE asset SET summary='围绕资源、地盘、组织、技术树积累成就感。核心是“从无到有”的建设满足——开荒种地、建城立派、从一亩三分地到商业帝国。' WHERE slug='genre-farming-flow' AND summary='流派设定:种田流(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要电竞/网游流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 以电竞或网游为核心，围绕操作、意识、团队配合展开。爽点来自操作高光时刻、rank 上升和赛场逆转。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-game-esports');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:电竞/网游(平台能力库下载)"', 'description: 操作封神 · 以电竞或网游为核心，围绕操作、意识、团队配合展开。爽点来自操作高光时刻、rank 上升和赛场逆转。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-game-esports');
UPDATE asset SET summary='以电竞或网游为核心，围绕操作、意识、团队配合展开。爽点来自操作高光时刻、rank 上升和赛场逆转。' WHERE slug='genre-game-esports' AND summary='流派设定:电竞/网游(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要治愈日常流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 用细节、关系、轻冲突和温柔回报稳定人物好感。核心是“陪伴感”——读者不是在看故事而是在和角色一起生活。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-healing-daily');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:治愈日常(平台能力库下载)"', 'description: 情绪陪伴 · 用细节、关系、轻冲突和温柔回报稳定人物好感。核心是“陪伴感”——读者不是在看故事而是在和角色一起生活。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-healing-daily');
UPDATE asset SET summary='用细节、关系、轻冲突和温柔回报稳定人物好感。核心是“陪伴感”——读者不是在看故事而是在和角色一起生活。' WHERE slug='genre-healing-daily' AND summary='流派设定:治愈日常(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要架空争霸流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 在架空历史或真实历史背景下，以军事征服和政治博弈为主线。核心是“从一城到天下”的扩张满足感。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-history-kingdom');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:架空争霸(平台能力库下载)"', 'description: 天下布武 · 在架空历史或真实历史背景下，以军事征服和政治博弈为主线。核心是“从一城到天下”的扩张满足感。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-history-kingdom');
UPDATE asset SET summary='在架空历史或真实历史背景下，以军事征服和政治博弈为主线。核心是“从一城到天下”的扩张满足感。' WHERE slug='genre-history-kingdom' AND summary='流派设定:架空争霸(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要历史穿越流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 穿越到历史时代，利用现代知识改变历史走向。核心是“降维打击”——用火药、造纸术、现代管理学在古代建立优势。张力来自时代限制和文化冲突。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-history-rebirth');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:历史穿越(平台能力库下载)"', 'description: 知识碾压 · 穿越到历史时代，利用现代知识改变历史走向。核心是“降维打击”——用火药、造纸术、现代管理学在古代建立优势。张力来自时代限制和文化冲突。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-history-rebirth');
UPDATE asset SET summary='穿越到历史时代，利用现代知识改变历史走向。核心是“降维打击”——用火药、造纸术、现代管理学在古代建立优势。张力来自时代限制和文化冲突。' WHERE slug='genre-history-rebirth' AND summary='流派设定:历史穿越(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要恐怖流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 氛围是第一生产力，恐怖来自对未知的恐惧。安全感→微妙不适→确认异常→恐惧升级→喘息循环推进，发现规则是生存关键，每3章打破一次已建立的模式。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-horror');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:恐怖(平台能力库下载)"', 'description: 未知恐惧 · 氛围是第一生产力，恐怖来自对未知的恐惧。安全感→微妙不适→确认异常→恐惧升级→喘息循环推进，发现规则是生存关键，每3章打破一次已建立的模式。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-horror');
UPDATE asset SET summary='氛围是第一生产力，恐怖来自对未知的恐惧。安全感→微妙不适→确认异常→恐惧升级→喘息循环推进，发现规则是生存关键，每3章打破一次已建立的模式。' WHERE slug='genre-horror' AND summary='流派设定:恐怖(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要无敌流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 读者知道主角强，但配角不知道。用误判、挑衅、碾压制造期待兑现。爽感来自“你们太小看他了”的优越感和“终于出手了”的畅快感。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-invincible-flow');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:无敌流(平台能力库下载)"', 'description: 压迫反杀 · 读者知道主角强，但配角不知道。用误判、挑衅、碾压制造期待兑现。爽感来自“你们太小看他了”的优越感和“终于出手了”的畅快感。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-invincible-flow');
UPDATE asset SET summary='读者知道主角强，但配角不知道。用误判、挑衅、碾压制造期待兑现。爽感来自“你们太小看他了”的优越感和“终于出手了”的畅快感。' WHERE slug='genre-invincible-flow' AND summary='流派设定:无敌流(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要异世界穿越流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 穿越者用旧世界知识在新世界立足：文化冲击供笑点也供危机，3章内立好世界规则')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-isekai');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:异世界穿越(平台能力库下载)"', 'description: 异界求生 · 穿越者用旧世界知识在新世界立足：文化冲击供笑点也供危机，3章内立好世界规则')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-isekai');
UPDATE asset SET summary='穿越者用旧世界知识在新世界立足：文化冲击供笑点也供危机，3章内立好世界规则' WHERE slug='genre-isekai' AND summary='流派设定:异世界穿越(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要科幻未来流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 以未来科技、星际文明、人工智能、虚拟现实为核心的硬核科幻。强调科技设定的合理性和未来社会的想象，爽点来自科技突破和文明跃迁。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-kehuan-future');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:科幻未来(平台能力库下载)"', 'description: 未来文明 · 以未来科技、星际文明、人工智能、虚拟现实为核心的硬核科幻。强调科技设定的合理性和未来社会的想象，爽点来自科技突破和文明跃迁。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-kehuan-future');
UPDATE asset SET summary='以未来科技、星际文明、人工智能、虚拟现实为核心的硬核科幻。强调科技设定的合理性和未来社会的想象，爽点来自科技突破和文明跃迁。' WHERE slug='genre-kehuan-future' AND summary='流派设定:科幻未来(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要轻松吐槽流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 用认知错位、吐槽、反套路和群聊式反馈降低压力。核心是“笑完之后剧情居然还在推进”——幽默不是装饰而是叙事手段。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-light-comedy');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:轻松吐槽(平台能力库下载)"', 'description: 反差喜感 · 用认知错位、吐槽、反套路和群聊式反馈降低压力。核心是“笑完之后剧情居然还在推进”——幽默不是装饰而是叙事手段。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-light-comedy');
UPDATE asset SET summary='用认知错位、吐槽、反套路和群聊式反馈降低压力。核心是“笑完之后剧情居然还在推进”——幽默不是装饰而是叙事手段。' WHERE slug='genre-light-comedy' AND summary='流派设定:轻松吐槽(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要现代灵异流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 现代都市背景下的灵异事件与超自然现象。区别于诡异流的规则恐怖，更注重灵异事件的调查、破解和人情冷暖。鬼物可被超度或对抗，强调悬疑推理与灵异元素结合。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-lingyi-modern');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:现代灵异(平台能力库下载)"', 'description: 灵异悬疑 · 现代都市背景下的灵异事件与超自然现象。区别于诡异流的规则恐怖，更注重灵异事件的调查、破解和人情冷暖。鬼物可被超度或对抗，强调悬疑推理与灵异元素结合。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-lingyi-modern');
UPDATE asset SET summary='现代都市背景下的灵异事件与超自然现象。区别于诡异流的规则恐怖，更注重灵异事件的调查、破解和人情冷暖。鬼物可被超度或对抗，强调悬疑推理与灵异元素结合。' WHERE slug='genre-lingyi-modern' AND summary='流派设定:现代灵异(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要游戏数据流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 系统面板统管成长：数值可追踪、升级与掉落守读者可预期的规则，爽点高频有节奏')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-litrpg');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:游戏数据流(平台能力库下载)"', 'description: 数值进阶 · 系统面板统管成长：数值可追踪、升级与掉落守读者可预期的规则，爽点高频有节奏')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-litrpg');
UPDATE asset SET summary='系统面板统管成长：数值可追踪、升级与掉落守读者可预期的规则，爽点高频有节奏' WHERE slug='genre-litrpg' AND summary='流派设定:游戏数据流(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要机甲/星际流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 以机甲、星舰和星际文明为核心的硬核科幻。爽点来自机甲战斗的视觉冲击、科技树升级和星际探索的宏大感。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-mecha-scifi');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:机甲/星际(平台能力库下载)"', 'description: 科技碾压 · 以机甲、星舰和星际文明为核心的硬核科幻。爽点来自机甲战斗的视觉冲击、科技树升级和星际探索的宏大感。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-mecha-scifi');
UPDATE asset SET summary='以机甲、星舰和星际文明为核心的硬核科幻。爽点来自机甲战斗的视觉冲击、科技树升级和星际探索的宏大感。' WHERE slug='genre-mecha-scifi' AND summary='流派设定:机甲/星际(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要凡人流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 弱主角在高压修仙世界靠信息、耐心和取舍向上爬。核心是风险可感、收益克制、每一步都要算计。读者的爽感来自“活下来了”而非“碾压了”。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-mortal-cultivation');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:凡人流(平台能力库下载)"', 'description: 谨慎求生 · 弱主角在高压修仙世界靠信息、耐心和取舍向上爬。核心是风险可感、收益克制、每一步都要算计。读者的爽感来自“活下来了”而非“碾压了”。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-mortal-cultivation');
UPDATE asset SET summary='弱主角在高压修仙世界靠信息、耐心和取舍向上爬。核心是风险可感、收益克制、每一步都要算计。读者的爽感来自“活下来了”而非“碾压了”。' WHERE slug='genre-mortal-cultivation' AND summary='流派设定:凡人流(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要通用流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 通用回退流派，不设固定体系，以信息、关系、资源、时间可追踪为准。核心是保持因果逻辑链与人物动机完整，按具体题材调整叙事重心，能力与责任匹配。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-other');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:通用(平台能力库下载)"', 'description: 通用回退 · 通用回退流派，不设固定体系，以信息、关系、资源、时间可追踪为准。核心是保持因果逻辑链与人物动机完整，按具体题材调整叙事重心，能力与责任匹配。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-other');
UPDATE asset SET summary='通用回退流派，不设固定体系，以信息、关系、资源、时间可追踪为准。核心是保持因果逻辑链与人物动机完整，按具体题材调整叙事重心，能力与责任匹配。' WHERE slug='genre-other' AND summary='流派设定:通用(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要升级流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 每一阶都得挣来：训练、顿悟与牺牲换来可见进阶，突破同时带来新力量、新敌人与内心挣扎')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-progression');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:升级流(平台能力库下载)"', 'description: 阶位攀升 · 每一阶都得挣来：训练、顿悟与牺牲换来可见进阶，突破同时带来新力量、新敌人与内心挣扎')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-progression');
UPDATE asset SET summary='每一阶都得挣来：训练、顿悟与牺牲换来可见进阶，突破同时带来新力量、新敌人与内心挣扎' WHERE slug='genre-progression' AND summary='流派设定:升级流(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要都市重生流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 主角重生回到过去，利用未来记忆改变命运。核心爽点是“我知道接下来会发生什么”——股票/房价/考试/灾难全部提前布局。张力来自蝴蝶效应导致的偏差和新变量。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-rebirth-urban');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:都市重生(平台能力库下载)"', 'description: 信息碾压 · 主角重生回到过去，利用未来记忆改变命运。核心爽点是“我知道接下来会发生什么”——股票/房价/考试/灾难全部提前布局。张力来自蝴蝶效应导致的偏差和新变量。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-rebirth-urban');
UPDATE asset SET summary='主角重生回到过去，利用未来记忆改变命运。核心爽点是“我知道接下来会发生什么”——股票/房价/考试/灾难全部提前布局。张力来自蝴蝶效应导致的偏差和新变量。' WHERE slug='genre-rebirth-urban' AND summary='流派设定:都市重生(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要宫斗/宅斗流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 在后宫或大家族中以智谋、关系和人心博弈为主线。核心是“表面平静，暗流涌动”——每一句话、每一个举动都有多层含义。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-romance-palace');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:宫斗/宅斗(平台能力库下载)"', 'description: 人心博弈 · 在后宫或大家族中以智谋、关系和人心博弈为主线。核心是“表面平静，暗流涌动”——每一句话、每一个举动都有多层含义。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-romance-palace');
UPDATE asset SET summary='在后宫或大家族中以智谋、关系和人心博弈为主线。核心是“表面平静，暗流涌动”——每一句话、每一个举动都有多层含义。' WHERE slug='genre-romance-palace' AND summary='流派设定:宫斗/宅斗(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要甜宠文流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 以高甜度恋爱互动为核心，低虐高甜。核心是“被宠着”的代入感——对方的每一个举动都在表达“我在乎你”。适合日常线和轻喜剧混合。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-romance-sweet');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:甜宠文(平台能力库下载)"', 'description: 甜蜜陪伴 · 以高甜度恋爱互动为核心，低虐高甜。核心是“被宠着”的代入感——对方的每一个举动都在表达“我在乎你”。适合日常线和轻喜剧混合。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-romance-sweet');
UPDATE asset SET summary='以高甜度恋爱互动为核心，低虐高甜。核心是“被宠着”的代入感——对方的每一个举动都在表达“我在乎你”。适合日常线和轻喜剧混合。' WHERE slug='genre-romance-sweet' AND summary='流派设定:甜宠文(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要奇幻言情流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 爱与魔法交织：化学反应戏每两三章一场，阶级、种族与阵营制造阻力，感情线驱动主角蜕变')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-romantasy');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:奇幻言情(平台能力库下载)"', 'description: 魔法恋曲 · 爱与魔法交织：化学反应戏每两三章一场，阶级、种族与阵营制造阻力，感情线驱动主角蜕变')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-romantasy');
UPDATE asset SET summary='爱与魔法交织：化学反应戏每两三章一场，阶级、种族与阵营制造阻力，感情线驱动主角蜕变' WHERE slug='genre-romantasy' AND summary='流派设定:奇幻言情(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要科幻流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 科技驱动一切冲突：探索、发现与星际政治博弈，奇观不破已立规则，每个突破带出新限制')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-sci-fi');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:科幻(平台能力库下载)"', 'description: 科技星海 · 科技驱动一切冲突：探索、发现与星际政治博弈，奇观不破已立规则，每个突破带出新限制')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-sci-fi');
UPDATE asset SET summary='科技驱动一切冲突：探索、发现与星际政治博弈，奇观不破已立规则，每个突破带出新限制' WHERE slug='genre-sci-fi' AND summary='流派设定:科幻(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要神豪流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 以财富、资产、身份权限提供强即时反馈。核心是“钱能解决的问题”用夸张方式解决——别人买不起的我买了，别人进不去的我进去了。爽点来自消费的视觉化和围观反应。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-shenhao-flow');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:神豪流(平台能力库下载)"', 'description: 资源碾压 · 以财富、资产、身份权限提供强即时反馈。核心是“钱能解决的问题”用夸张方式解决——别人买不起的我买了，别人进不去的我进去了。爽点来自消费的视觉化和围观反应。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-shenhao-flow');
UPDATE asset SET summary='以财富、资产、身份权限提供强即时反馈。核心是“钱能解决的问题”用夸张方式解决——别人买不起的我买了，别人进不去的我进去了。爽点来自消费的视觉化和围观反应。' WHERE slug='genre-shenhao-flow' AND summary='流派设定:神豪流(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要模拟器流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 通过模拟、轮回、预演获取信息差。核心是“失败也是收益”——每次死亡都带回一条改变现实的关键信息。读者享受的是“我知道接下来会发生什么”的优越感。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-simulator-flow');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:模拟器流(平台能力库下载)"', 'description: 试错推演 · 通过模拟、轮回、预演获取信息差。核心是“失败也是收益”——每次死亡都带回一条改变现实的关键信息。读者享受的是“我知道接下来会发生什么”的优越感。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-simulator-flow');
UPDATE asset SET summary='通过模拟、轮回、预演获取信息差。核心是“失败也是收益”——每次死亡都带回一条改变现实的关键信息。读者享受的是“我知道接下来会发生什么”的优越感。' WHERE slug='genre-simulator-flow' AND summary='流派设定:模拟器流(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要系统末世流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 系统降临末世：升级、占地盘、重建秩序三线推进，威胁随等级不断升级')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-system-apocalypse');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:系统末世(平台能力库下载)"', 'description: 系统求生 · 系统降临末世：升级、占地盘、重建秩序三线推进，威胁随等级不断升级')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-system-apocalypse');
UPDATE asset SET summary='系统降临末世：升级、占地盘、重建秩序三线推进，威胁随等级不断升级' WHERE slug='genre-system-apocalypse' AND summary='流派设定:系统末世(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要系统流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 用任务、奖励、面板、等级差驱动持续爽点。系统面板让成长可视化，任务链让剧情有方向。适合与几乎所有流派混合。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-system-flow');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:系统流(平台能力库下载)"', 'description: 成长反馈 · 用任务、奖励、面板、等级差驱动持续爽点。系统面板让成长可视化，任务链让剧情有方向。适合与几乎所有流派混合。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-system-flow');
UPDATE asset SET summary='用任务、奖励、面板、等级差驱动持续爽点。系统面板让成长可视化，任务链让剧情有方向。适合与几乎所有流派混合。' WHERE slug='genre-system-flow' AND summary='流派设定:系统流(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要爬塔流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 一层一个独立世界：过试炼、获能力、逐层登顶，层间难度可见升级、赌注透明')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-tower-climber');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:爬塔流(平台能力库下载)"', 'description: 逐层登塔 · 一层一个独立世界：过试炼、获能力、逐层登顶，层间难度可见升级、赌注透明')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-tower-climber');
UPDATE asset SET summary='一层一个独立世界：过试炼、获能力、逐层登顶，层间难度可见升级、赌注透明' WHERE slug='genre-tower-climber' AND summary='流派设定:爬塔流(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要都市搞笑流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 以认知错位、身份反差和日常吐槽驱动的都市轻喜剧。爽点来自“反差萌”和“观众知道但角色不知道”的信息差笑料。适合搭配恋爱线和日常线。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-urban-comedy');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:都市搞笑(平台能力库下载)"', 'description: 反差喜感 · 以认知错位、身份反差和日常吐槽驱动的都市轻喜剧。爽点来自“反差萌”和“观众知道但角色不知道”的信息差笑料。适合搭配恋爱线和日常线。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-urban-comedy');
UPDATE asset SET summary='以认知错位、身份反差和日常吐槽驱动的都市轻喜剧。爽点来自“反差萌”和“观众知道但角色不知道”的信息差笑料。适合搭配恋爱线和日常线。' WHERE slug='genre-urban-comedy' AND summary='流派设定:都市搞笑(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要都市异能流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 在职场、家庭、校园等现实场景嵌入超能力。爽点来自普通社会秩序被异能改写——排队时瞬移、谈判时读心、考试时预知。核心是“现实感”和“超凡感”的碰撞。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-urban-power');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:都市异能(平台能力库下载)"', 'description: 现实反差 · 在职场、家庭、校园等现实场景嵌入超能力。爽点来自普通社会秩序被异能改写——排队时瞬移、谈判时读心、考试时预知。核心是“现实感”和“超凡感”的碰撞。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-urban-power');
UPDATE asset SET summary='在职场、家庭、校园等现实场景嵌入超能力。爽点来自普通社会秩序被异能改写——排队时瞬移、谈判时读心、考试时预知。核心是“现实感”和“超凡感”的碰撞。' WHERE slug='genre-urban-power' AND summary='流派设定:都市异能(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要都市流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 以商战、社交博弈和信息差驱动，权力来自人脉、资本与制度位置而非武力。钱权必须落地，每次晋升都要有实打实的交割，主角不是全知全能。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-urban');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:都市(平台能力库下载)"', 'description: 钱权博弈 · 以商战、社交博弈和信息差驱动，权力来自人脉、资本与制度位置而非武力。钱权必须落地，每次晋升都要有实打实的交割，主角不是全知全能。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-urban');
UPDATE asset SET summary='以商战、社交博弈和信息差驱动，权力来自人脉、资本与制度位置而非武力。钱权必须落地，每次晋升都要有实打实的交割，主角不是全知全能。' WHERE slug='genre-urban' AND summary='流派设定:都市(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要废柴逆袭流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 从羞辱、误解、资源匮乏起步，靠金手指或旧底牌逐层翻身。核心是“压得越深，弹得越高”——前期的每一份屈辱都是后期的爽点弹药。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-waste-comeback');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:废柴逆袭(平台能力库下载)"', 'description: 低谷翻盘 · 从羞辱、误解、资源匮乏起步，靠金手指或旧底牌逐层翻身。核心是“压得越深，弹得越高”——前期的每一份屈辱都是后期的爽点弹药。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-waste-comeback');
UPDATE asset SET summary='从羞辱、误解、资源匮乏起步，靠金手指或旧底牌逐层翻身。核心是“压得越深，弹得越高”——前期的每一份屈辱都是后期的爽点弹药。' WHERE slug='genre-waste-comeback' AND summary='流派设定:废柴逆袭(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要诡异流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 以规则恐怖/诡异事件为核心，鬼不可被杀死，强调压迫感与求生')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-weird-mystery');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:诡异流(平台能力库下载)"', 'description: 诡 · 以规则恐怖/诡异事件为核心，鬼不可被杀死，强调压迫感与求生')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-weird-mystery');
UPDATE asset SET summary='以规则恐怖/诡异事件为核心，鬼不可被杀死，强调压迫感与求生' WHERE slug='genre-weird-mystery' AND summary='流派设定:诡异流(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要武林江湖流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 以武林江湖的恩怨纷争、门派角逐为核心。强调“快意恩仇，剑出无悔”，节奏比传统武侠更快，更注重江湖人情和刀剑相交的畅快。以古龙风格为标杆。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-wuxia-martial');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:武林江湖(平台能力库下载)"', 'description: 快意恩仇 · 以武林江湖的恩怨纷争、门派角逐为核心。强调“快意恩仇，剑出无悔”，节奏比传统武侠更快，更注重江湖人情和刀剑相交的畅快。以古龙风格为标杆。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-wuxia-martial');
UPDATE asset SET summary='以武林江湖的恩怨纷争、门派角逐为核心。强调“快意恩仇，剑出无悔”，节奏比传统武侠更快，更注重江湖人情和刀剑相交的畅快。以古龙风格为标杆。' WHERE slug='genre-wuxia-martial' AND summary='流派设定:武林江湖(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要传统武侠流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 以江湖恩怨、侠义精神、武功绝学为核心的传统武侠。强调“侠之大者，为国为民”，武功招式有出处，恩怨情仇有承袭。以金庸风格为标杆。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-wuxia-traditional');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:传统武侠(平台能力库下载)"', 'description: 侠义江湖 · 以江湖恩怨、侠义精神、武功绝学为核心的传统武侠。强调“侠之大者，为国为民”，武功招式有出处，恩怨情仇有承袭。以金庸风格为标杆。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-wuxia-traditional');
UPDATE asset SET summary='以江湖恩怨、侠义精神、武功绝学为核心的传统武侠。强调“侠之大者，为国为民”，武功招式有出处，恩怨情仇有承袭。以金庸风格为标杆。' WHERE slug='genre-wuxia-traditional' AND summary='流派设定:传统武侠(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要宗门经营流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 主角作为掌门或核心弟子经营修仙门派。双线叙事：个人修炼+宗门建设。爽点来自弟子成长、门派排名提升和资源版图扩张。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-xianxia-sect');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:宗门经营(平台能力库下载)"', 'description: 门派崛起 · 主角作为掌门或核心弟子经营修仙门派。双线叙事：个人修炼+宗门建设。爽点来自弟子成长、门派排名提升和资源版图扩张。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-xianxia-sect');
UPDATE asset SET summary='主角作为掌门或核心弟子经营修仙门派。双线叙事：个人修炼+宗门建设。爽点来自弟子成长、门派排名提升和资源版图扩张。' WHERE slug='genre-xianxia-sect' AND summary='流派设定:宗门经营(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要仙侠流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 从炼气到飞升，修行以境界递进为骨架。核心是修资源、修心境、修因果——每次突破必有积累过程，每件法宝皆有代价，天道规则不可违反。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-xianxia');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:仙侠(平台能力库下载)"', 'description: 修真问道 · 从炼气到飞升，修行以境界递进为骨架。核心是修资源、修心境、修因果——每次突破必有积累过程，每件法宝皆有代价，天道规则不可违反。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-xianxia');
UPDATE asset SET summary='从炼气到飞升，修行以境界递进为骨架。核心是修资源、修心境、修因果——每次突破必有积累过程，每件法宝皆有代价，天道规则不可违反。' WHERE slug='genre-xianxia' AND summary='流派设定:仙侠(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要玄幻流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 以战斗与资源获取驱动，主角利益驱动、杀伐果断。三章内必有明确反馈——打脸、收益兑现、信息反转或地位变化；金手指有上限、有代价、有触发条件。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-xuanhuan');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:玄幻(平台能力库下载)"', 'description: 杀伐升级 · 以战斗与资源获取驱动，主角利益驱动、杀伐果断。三章内必有明确反馈——打脸、收益兑现、信息反转或地位变化；金手指有上限、有代价、有触发条件。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-xuanhuan');
UPDATE asset SET summary='以战斗与资源获取驱动，主角利益驱动、杀伐果断。三章内必有明确反馈——打脸、收益兑现、信息反转或地位变化；金手指有上限、有代价、有触发条件。' WHERE slug='genre-xuanhuan' AND summary='流派设定:玄幻(平台能力库下载)';
UPDATE asset_content SET content = replace(content, 'whenToUse: "需要无限流流派的设定、世界观与爽点结构时引用。"', 'whenToUse: 主角在恐怖片与副本世界之间轮回求生，靠完成任务结算奖励、兑换强化逐步变强。核心是“高压缩本＋结算成长”的循环，以及团队在规则夹缝中的博弈与对轮回真相的追问。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-无限流');
UPDATE asset_content SET content = replace(content, 'description: "流派设定:无限流(平台能力库下载)"', 'description: 副本轮回 · 主角在恐怖片与副本世界之间轮回求生，靠完成任务结算奖励、兑换强化逐步变强。核心是“高压缩本＋结算成长”的循环，以及团队在规则夹缝中的博弈与对轮回真相的追问。')
WHERE path='SKILL.md' AND asset_id IN (SELECT id FROM asset WHERE slug='genre-无限流');
UPDATE asset SET summary='主角在恐怖片与副本世界之间轮回求生，靠完成任务结算奖励、兑换强化逐步变强。核心是“高压缩本＋结算成长”的循环，以及团队在规则夹缝中的博弈与对轮回真相的追问。' WHERE slug='genre-无限流' AND summary='流派设定:无限流(平台能力库下载)';
-- novel-source 拆书技能描述写实：写死通用句换成书的真实信息（流派+章数）。
-- genre 从 SKILL.md frontmatter 提取（英文流派名映射中文），章数关联 tianwang_source。
-- 只修仍为写死通用句的行，幂等；生产同构适用。
WITH src AS (
  SELECT a.id AS asset_id,
    regexp_replace(regexp_replace(a.slug, '^novel-source-', ''), '-[0-9a-f]{12}$', '') AS graph_id,
    btrim((regexp_match(c.content, 'genre: *"?([^"\n]+)'))[1]) AS genre_raw
  FROM asset a
  JOIN asset_content c ON c.asset_id = a.id AND c.path = 'SKILL.md'
  WHERE a.type='skill' AND a.slug LIKE 'novel-source-%'
),
mapped AS (
  SELECT s.asset_id, s.graph_id,
    CASE s.genre_raw
      WHEN 'infinite' THEN '无限流' WHEN 'xianxia' THEN '仙侠'
      WHEN 'urban' THEN '都市' WHEN 'fantasy' THEN '奇幻'
      WHEN 'scifi' THEN '科幻' WHEN 'romance' THEN '言情'
      WHEN 'other' THEN NULL ELSE s.genre_raw END AS genre
  FROM src s
)
UPDATE asset a SET summary = btrim(concat_ws(' · ',
  m.genre,
  CASE WHEN s.chapter_count IS NOT NULL THEN '全书' || s.chapter_count || '章已拆' END,
  '可查全书索引、图谱证据与人物设定，支持问答与二创参考'))
FROM mapped m LEFT JOIN tianwang_source s ON s.source_id = m.graph_id
WHERE a.id = m.asset_id
  AND (a.summary = '可查询的小说全书索引与图谱资产，支持问答与同人/魔改/续写/混改参考。'
    OR a.summary = '可查询的小说索引、拆解资产与证据图谱。'
    OR coalesce(btrim(a.summary), '') = '');
