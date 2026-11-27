-- 天王预制书目扩充：番茄小说完本爆款（2026-10-20 老板拍板口径）
--
-- 与 2026-09-27 拍板的「书目主数据归 PG」同一机制：书只是 book_catalog 里的
-- 预制占位行（deconstruction_status='preset'），谁先拆完谁置 ready，全平台可见。
-- 数据源：docs/tianwang-fanqie-novels.md（16 本已完结爆款，逐本经番茄官网核实；
-- 起点/阅文书已剔除）。不加 asset 行、不动图谱——预制书只进 book_catalog。
--
-- 幂等：slug 冲突跳过，可安全重跑。

-- 002 的 CHECK 白名单漏了 'preset'（线上库已手工放宽，迁移链缺这条 DDL，
-- 干净环境跑 125/migrate 脚本会撞约束）。这里重建为与线上一致的宽版。
ALTER TABLE book_catalog DROP CONSTRAINT IF EXISTS book_catalog_deconstruction_status_check;
ALTER TABLE book_catalog ADD CONSTRAINT book_catalog_deconstruction_status_check
  CHECK (deconstruction_status IN ('not_started','preset','in_progress','ready','failed'));

-- 006 的「粗细状态自洽」约束同样没给预制占位行留口子：stage='pending' 只认 not_started，
-- 下面插 preset+pending 必撞（线上库已手工放掉这条约束，迁移链里同样缺 DDL——
-- 2026-10-20 测试库从零重放 163 实锤）。补成允许 pending 配 preset 的版本，其余规则不变。
ALTER TABLE book_catalog DROP CONSTRAINT IF EXISTS book_catalog_stage_consistent;
ALTER TABLE book_catalog ADD CONSTRAINT book_catalog_stage_consistent CHECK (
  (stage = 'pending' AND deconstruction_status IN ('not_started','preset')) OR
  (stage = 'ready'   AND deconstruction_status = 'ready')       OR
  (stage = 'failed'  AND deconstruction_status = 'failed')      OR
  (stage NOT IN ('pending','ready','failed') AND deconstruction_status = 'in_progress')
);

INSERT INTO book_catalog
  (slug, title, author, category, year, tags, short_description,
   deconstruction_status, stage, source_blob_key)
VALUES
  -- ── 男频（2024/2025 年度巅峰榜完结作品）──
  ('shiri_zhongyan', '十日终焉', '杀虫队队员', 'fanqie_hit', '',
   '{推理,无限流,末日求生,群像,惊悚游戏}',
   '悬疑脑洞天花板：被捉到「终焉之地」的人们在死亡游戏中觉醒超自然之力，层层反转直指湮灭真相。2024 年度巅峰 TOP1，实体销量超 300 万册。',
   'preset', 'pending', 'tianwang-preset'),
  ('wo_zai_jingshenbingyuan_xue_zhanshen', '我在精神病院学斩神', '三九音域', 'fanqie_hit', '2023',
   '{都市高武,热血,动漫原著}',
   '神秘病院里学斩神——番茄进站必读爆款，动漫《斩神》原著，2024 年度巅峰 TOP2。',
   'preset', 'pending', 'tianwang-preset'),
  ('wo_bushi_xishen', '我不是戏神', '三九音域', 'fanqie_hit', '2023',
   '{都市高武,穿越,中式怪诞,戏曲}',
   '赤色流星后文明停滞，戏子屹立废墟之上以表演对抗灰界诡异——2025 年度巅峰 TOP1，澳门国际科幻奖最佳科幻网络文学。',
   'preset', 'pending', 'tianwang-preset'),
  ('zhushen_yuxi', '诸神愚戏', '一月九十秋', 'fanqie_hit', '',
   '{神明末世,排位游戏,无限流,群像}',
   '神明末世+排位游戏+多命途职业组合，无系统不无敌的群像爽文；唯一连续两年入选年度巅峰榜（2024 TOP4、2025 TOP3）。',
   'preset', 'pending', 'tianwang-preset'),
  ('yishou_micheng', '异兽迷城', '彭湃', 'fanqie_hit', '',
   '{都市高武,系统,都市异能}',
   '发现城市真相的高阳获得「活得越久就越强」的系统，一场羔羊与狼的厮杀游戏展开——2024 年度巅峰 TOP5，实体书 8 册。',
   'preset', 'pending', 'tianwang-preset'),
  ('kaiju_ditan_mai_dali', '开局地摊卖大力', '弈青锋', 'fanqie_hit', '',
   '{都市高武,系统,灵气复苏}',
   '灵气复苏时代，江南开局觉醒最强地摊系统，大力药水供不应求——2024 年度巅峰 TOP9，同名动漫已开播。',
   'preset', 'pending', 'tianwang-preset'),
  ('congqian_youzuo_zhenyaoguan', '从前有座镇妖关', '徐二家的猫', 'fanqie_hit', '',
   '{都市高武,热血,群像}',
   '这座关寸寸染血，这群人不死不还，只为身后万家灯火岁岁平安——2024 年度巅峰 TOP10。',
   'preset', 'pending', 'tianwang-preset'),
  ('mori_shengcun_fangan_gongyingshang', '末日生存方案供应商', '板面王仔', 'fanqie_hit', '',
   '{科幻,末世,求生}',
   '末日来临，他靠提前兜售生存方案成为最大供应商——2025 年度巅峰 TOP4，实体书已出版。',
   'preset', 'pending', 'tianwang-preset'),
  ('kaichang_shengwan_gou_dao_tianhuang_dilao', '开局长生万古，苟到天荒地老', '紫灵风雪', 'fanqie_hit', '',
   '{玄幻脑洞,长生流,苟道}',
   '系统赋我长生，活着终会无敌——苟到天荒地老的长生流代表作，出版名《长生烬》，2025 年度巅峰 TOP6。',
   'preset', 'pending', 'tianwang-preset'),
  ('xuejie_biepa_wo_lai_baohu_ni', '学姐别怕，我来保护你', '隔胳呜呜', 'fanqie_hit', '',
   '{都市日常,恋爱,人工智能}',
   '与人工智能学姐的日常恋爱喜剧，出版名《心跳引擎》，2025 年度巅峰 TOP9。',
   'preset', 'pending', 'tianwang-preset'),
  ('guishe', '诡舍', '夜来风雨声丶', 'fanqie_hit', '',
   '{悬疑脑洞,无限流,规则怪谈}',
   '诡舍之中规则怪谈环伺——番茄完本榜 TOP1、热播榜 TOP1，9.7 分，同名漫画播放破亿，2024 年度巅峰 TOP6。',
   'preset', 'pending', 'tianwang-preset'),
  -- ── 女频（2025 女频年度书单完结作品 + 2024 榜女频独苗）──
  ('youxi_ruqin', '游戏入侵', '猫不秃', 'fanqie_hit', '2026',
   '{无限流,游戏,无CP,女强}',
   '现实被游戏入侵，女主在无限流副本里抢夺男女主机缘——2025 女频年度 TOP1，曾 455 万+ 在读。',
   'preset', 'pending', 'tianwang-preset'),
  ('dian_doudian_dian_dianhao_a', '癫，都癫，癫点好啊', '小盐子', 'fanqie_hit', '2024',
   '{现代言情,娱乐圈,沙雕,短剧}',
   '娱乐圈「癫文」代表作，全员发癫整顿职场——2025 女频年度 TOP2，同名短剧已上线。',
   'preset', 'pending', 'tianwang-preset'),
  ('changmao_laoshi', '长矛老师', '山外', 'fanqie_hit', '',
   '{现代言情,娱乐圈,恋综,玩梗}',
   '原名《你贩剑，我发癫，联手整顿娱乐圈》：叛逆霸总×反骨顶流，女频唯一入选 2024 年度巅峰榜 TOP8 的「癫文」开山作。',
   'preset', 'pending', 'tianwang-preset'),
  ('yinian_gui_shan_jin', '一念归山烬', '初一见月', 'fanqie_hit', '',
   '{玄幻言情,古代言情,萌兽}',
   '站内名《逆天萌兽：绝世妖女倾天下》——2025 女频年度 TOP5，31.8 万人点评 9.7 分，实体书已出版。',
   'preset', 'pending', 'tianwang-preset'),
  ('suisui_chunhuan', '岁岁春欢', '超爱小螃蟹', 'fanqie_hit', '',
   '{古代言情,宫斗宅斗,双重生}',
   '站内名《和渣夫同归于尽后又双双重生了》——双重生宫斗爽文，2025 女频年度 TOP7，实体书已出版。',
   'preset', 'pending', 'tianwang-preset')
ON CONFLICT (slug) DO NOTHING;
