-- 天王预制书目扩充·第二步：番茄书的 asset 行与作者行
--
-- /api/v1/tianwang/catalog 的书卡与作者分组完全来自 asset 表（书 type='book'、
-- 作者 type='author'）；163 只插了 book_catalog 占位行，页面上还看不到。
-- 本迁移按起点 211 本的既有口径补齐：
--   书   = asset(type='book', public, approved, creator_user_id NULL,
--                source='user', subtype='', graph_id=slug, blob_key NULL)
--   作者 = asset(type='author', public, approved, tags[0]=渠道分类,
--                author 字段=渠道 label)
-- 最后按 125 的规则回填 book_catalog.asset_id（同 slug 同 title 同 author 才关联）。
-- 幂等：NOT EXISTS 防重，可安全重跑。

-- ── 书（16 本，slug 与 163 的 book_catalog 行一致）──
INSERT INTO asset (type, slug, title, author, subtype, source, origin, visibility, review_status, creator_user_id, summary, tags, graph_id)
SELECT 'book', v.slug, v.title, v.author, '', 'user', NULL, 'public', 'approved', NULL, v.summary, v.tags::text[], v.slug
FROM (VALUES
  ('shiri_zhongyan', '十日终焉', '杀虫队队员', '被捉到终焉之地的人们，在死亡游戏中觉醒超自然之力。', ARRAY['悬疑','无限流']),
  ('wo_zai_jingshenbingyuan_xue_zhanshen', '我在精神病院学斩神', '三九音域', '在神秘病院学斩神的都市高武之作，动漫《斩神》原著。', ARRAY['都市','热血']),
  ('wo_bushi_xishen', '我不是戏神', '三九音域', '赤色流星后文明停滞，戏子以表演对抗灰界诡异。', ARRAY['都市','戏曲','怪诞']),
  ('zhushen_yuxi', '诸神愚戏', '一月九十秋', '神明末世排位游戏，男主背后五位神明做靠山。', ARRAY['都市','无限流']),
  ('yishou_micheng', '异兽迷城', '彭湃', '活得越久就越强，一场羔羊与狼的厮杀游戏。', ARRAY['都市','系统']),
  ('kaiju_ditan_mai_dali', '开局地摊卖大力', '弈青锋', '灵气复苏时代，最强地摊系统供不应求。', ARRAY['都市','系统']),
  ('congqian_youzuo_zhenyaoguan', '从前有座镇妖关', '徐二家的猫', '一座关寸寸染血，一群人不死不还。', ARRAY['都市','热血']),
  ('mori_shengcun_fangan_gongyingshang', '末日生存方案供应商', '板面王仔', '末日来临，靠兜售生存方案成为最大供应商。', ARRAY['科幻','末世']),
  ('kaichang_shengwan_gou_dao_tianhuang_dilao', '开局长生万古，苟到天荒地老', '紫灵风雪', '系统赋我长生，苟到天荒地老。', ARRAY['玄幻','长生']),
  ('xuejie_biepa_wo_lai_baohu_ni', '学姐别怕，我来保护你', '隔胳呜呜', '与人工智能学姐的日常恋爱喜剧。', ARRAY['都市','恋爱']),
  ('guishe', '诡舍', '夜来风雨声丶', '诡舍之中规则怪谈环伺，破局求生。', ARRAY['悬疑','规则怪谈']),
  ('youxi_ruqin', '游戏入侵', '猫不秃', '现实被游戏入侵，女主在副本里抢夺机缘逆袭。', ARRAY['无限流','女强']),
  ('dian_doudian_dian_dianhao_a', '癫，都癫，癫点好啊', '小盐子', '娱乐圈全员发癫整顿职场。', ARRAY['言情','娱乐圈']),
  ('changmao_laoshi', '长矛老师', '山外', '叛逆霸总与反骨顶流联手整顿娱乐圈。', ARRAY['言情','娱乐圈']),
  ('yinian_gui_shan_jin', '一念归山烬', '初一见月', '逆天萌兽伴身，绝世妖女倾天下。', ARRAY['言情','玄幻']),
  ('suisui_chunhuan', '岁岁春欢', '超爱小螃蟹', '双重生宫斗，和渣夫同归于尽后又双双重生。', ARRAY['言情','宫斗'])
) AS v(slug, title, author, summary, tags)
WHERE NOT EXISTS (SELECT 1 FROM asset a WHERE a.type='book' AND a.slug=v.slug);

-- ── 作者（15 位；三九音域名下两本共用一行）──
INSERT INTO asset (type, slug, title, author, subtype, source, origin, visibility, review_status, creator_user_id, summary, tags)
SELECT 'author', v.slug, v.title, '番茄爆款', '', 'user', NULL, 'public', 'approved', NULL, v.summary, ARRAY['fanqie_hit']
FROM (VALUES
  ('shachong_duiduiyuan', '杀虫队队员', '悬疑脑洞人气作家，代表作《十日终焉》，2024 年度巅峰 TOP1，实体销量超 300 万册。'),
  ('sanjiu_yinyu', '三九音域', '番茄殿堂级作家，代表作《我在精神病院学斩神》《我不是戏神》，爆款动漫《斩神》原著作者。'),
  ('yiyue_jiushiqiu', '一月九十秋', '代表作《诸神愚戏》，唯一连续两年入选番茄年度巅峰榜的作者。'),
  ('pengpai', '彭湃', '代表作《异兽迷城》，实体书出版 8 册。'),
  ('yiqingfeng', '弈青锋', '代表作《开局地摊卖大力》，同名动漫已开播。'),
  ('xu_erjia_de_mao', '徐二家的猫', '代表作《从前有座镇妖关》，热血群像镇妖文。'),
  ('banmian_wangzai', '板面王仔', '代表作《末日生存方案供应商》，实体书已出版。'),
  ('ziling_fengxue', '紫灵风雪', '代表作《开局长生万古，苟到天荒地老》，出版名《长生烬》。'),
  ('gegewuwu', '隔胳呜呜', '代表作《学姐别怕，我来保护你》，出版名《心跳引擎》。'),
  ('yelai_fengyusheng', '夜来风雨声丶', '代表作《诡舍》，番茄完本榜 TOP1，同名漫画播放破亿。'),
  ('maobutu', '猫不秃', '代表作《游戏入侵》，2025 女频年度 TOP1。'),
  ('xiaoyanzi', '小盐子', '代表作《癫，都癫，癫点好啊》，娱乐圈「癫文」代表作，同名短剧已上线。'),
  ('shanwai', '山外', '代表作《长矛老师》，「癫文」开山作，女频唯一入选 2024 年度巅峰榜。'),
  ('chuyijianyue', '初一见月', '代表作《一念归山烬》，31.8 万人点评 9.7 分。'),
  ('chaoai_xiaopangxie', '超爱小螃蟹', '代表作《岁岁春欢》，双重生宫斗爽文。')
) AS v(slug, title, summary)
WHERE NOT EXISTS (SELECT 1 FROM asset a WHERE a.type='author' AND a.slug=v.slug);

-- ── 回填 book_catalog.asset_id（照 125 规则：slug/title/author 三者一致才关联）──
UPDATE book_catalog bc SET asset_id=a.id
FROM asset a
WHERE bc.slug IN ('shiri_zhongyan','wo_zai_jingshenbingyuan_xue_zhanshen','wo_bushi_xishen','zhushen_yuxi',
                  'yishou_micheng','kaiju_ditan_mai_dali','congqian_youzuo_zhenyaoguan',
                  'mori_shengcun_fangan_gongyingshang','kaichang_shengwan_gou_dao_tianhuang_dilao',
                  'xuejie_biepa_wo_lai_baohu_ni','guishe','youxi_ruqin','dian_doudian_dian_dianhao_a',
                  'changmao_laoshi','yinian_gui_shan_jin','suisui_chunhuan')
  AND bc.deconstruction_status='preset' AND bc.asset_id IS NULL
  AND a.type='book' AND a.slug=bc.slug AND a.title=bc.title AND a.author=bc.author
  AND (a.creator_user_id IS NULL OR a.creator_user_id='system') AND a.visibility='public' AND a.blob_key IS NULL;
