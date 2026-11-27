-- One-time, user-approved copy reset. Keep source feeds, private runs and user books.
-- Archive complete rows before removing the pre-2026-09-15 public demo cards/templates.
CREATE TABLE IF NOT EXISTS tianmo_copy_cleanup_archive (
  id TEXT PRIMARY KEY, snapshot JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
DO $migration$
DECLARE
  template_content TEXT := $approved$书名简介只采用已确认的网文爆点简介模式，不另加文艺短名、新闻标题、第一人称剧情句或其他文案模板。
书名格式：题材/爆点词：具体身份或职业，开局核心能力、收益或危机。给出一个最终书名，不把多个候选用书名号、竖线或换行拼接。若外层创作步骤要求候选数组，候选分别存入数组，最终书名仍只有一个。
简介按以下同一结构写成连续的小说推荐文案，约350—650字，短段换行：
1. 首行4—6个【】卖点标签，用 + 连接；每个标签分别说明题材、独特机制、身份或情绪卖点，必须在下文兑现。
2. 以具体异常、危机或爆发事件开场，紧接主角被轻视的身份与真正底牌的落差，不写策划说明或新闻复述。
3. 用【能力名：具体效果】展示核心机制，并用（规则、次数限制或代价）说明约束。能力必须改变眼前的事件；谍战等题材可写情报或身份词条，不强加系统、SSS等级或超自然能力。
4. 用一个明确的行动和场面兑现能力与爽点，让敌人或旁人的反应形成反差；最后用反差对白或身份反转留下继续读下去的钩子，不交代完整结局。
统一样例一：诡名：SSS级录名使，开局百万真名
【东方民俗异闻】+【唯一SSS级录名使】+【名字即战力】+【无系统只有花名册】+【升级流】+【爽文】
姓名普查之夜，名字被念到的人会消失；被偷走名字的少年反而掌握百万真名。【职业特性：凡被你说出的名字，皆归你名下】（每天只能说三个名字，说错一个字，失去自己的存在）。敌人以为可以靠人数耗尽他，他却翻开名册：“可是……我名下有你们所有人的名字啊。”
统一样例二：谍战：乙级修械师，开局修出敌营密档
【年代谍战】+【旧物读忆】+【三重潜伏】+【信仰拉扯】+【克制隐忍】
试车台爆炸，一个被轻视的乙级修械师攥住带血齿轮，读到敌方密电；他也是被注销代号的潜伏者。【旧物读忆：触碰旧物，读取持有者最后72小时记忆碎片】（每读一次，抹去自己的72小时）。名单里的第一个代号却指向枕边人，能力兑现与身份反噬同时到来。
学习这两个样例的书名结构、标签、机制词条、叙事节奏和结尾钩子，不复制人名、情节或能力。沿用用户确认的世界观，不能为了格式另造矛盾设定，不虚构榜单成绩。
封面文字、卡片标题、弹窗标题和方案bookTitle必须逐字一致，简介必须兑现同一个书名的身份、能力和开局事件。只输出所需内容，不附模板说明或备选标题。$approved$;
  old_assets BIGINT[];
  all_assets BIGINT[];
  old_cards TEXT[];
  library JSONB;
  retained_id BIGINT;
BEGIN
  IF EXISTS (SELECT 1 FROM tianmo_copy_cleanup_archive WHERE id='20260915-approved-copy') THEN RETURN; END IF;
  SELECT array_agg(id) INTO all_assets FROM asset WHERE type='prompt_template' AND subtype='brainstorm-synopsis'
    AND slug IN ('synopsis-awaken-system','synopsis-possession-revenge','synopsis-generic-hook','synopsis-trigger-payoff','synopsis-daily-choice');
  SELECT array_agg(id) INTO old_assets FROM asset WHERE id=ANY(all_assets) AND slug<>'synopsis-awaken-system';
  SELECT array_agg(id) INTO old_cards FROM tianmo_brainstorm_card
    WHERE used_count=0 AND id IN (
      'bs-2026-09-08-1-287',
      'bs-2026-09-08-1-461',
      'bs-2026-09-08-1-472',
      'bs-2026-09-08-1-489',
      'bs-2026-09-08-2-287',
      'bs-2026-09-08-2-461',
      'bs-2026-09-08-2-489',
      'bs-2026-09-08-3-287',
      'bs-2026-09-08-3-489',
      'bs-2026-09-09-1-511',
      'bs-2026-09-09-2-511',
      'bs-2026-09-09-2-78',
      'bs-2026-09-09-3-511',
      'bs-2026-09-09-3-78',
      'bs-2026-09-12-1-124',
      'bs-2026-09-12-1-265',
      'bs-2026-09-12-1-946',
      'bs-2026-09-13-1-26',
      'bs-2026-09-13-1-41',
      'bs-2026-09-13-1-414',
      'bs-2026-09-13-1-98',
      'bs-2026-09-13-2-26',
      'bs-2026-09-13-2-41',
      'bs-2026-09-13-2-414',
      'bs-2026-09-13-3-41',
      'bs-2026-09-13-3-414',
      'bs-2026-09-14-1-552',
      'bs-2026-09-14-1-583',
      'bs-2026-09-14-1-639',
      'bs-2026-09-14-2-552',
      'bs-2026-09-14-2-583',
      'bs-2026-09-14-2-639',
      'bs-2026-09-14-3-552',
      'bs-2026-09-14-3-583',
      'bs-2026-09-14-3-639');
  INSERT INTO tianmo_copy_cleanup_archive(id,snapshot) VALUES('20260915-approved-copy',jsonb_build_object(
    'cards',(SELECT coalesce(jsonb_agg(to_jsonb(c)),'[]') FROM tianmo_brainstorm_card c WHERE id=ANY(old_cards)),
    'events',(SELECT coalesce(jsonb_agg(to_jsonb(e)),'[]') FROM tianmo_card_event e WHERE card_id=ANY(old_cards)),
    'assets',(SELECT coalesce(jsonb_agg(to_jsonb(a)),'[]') FROM asset a WHERE id=ANY(all_assets)),
    'content',(SELECT coalesce(jsonb_agg(to_jsonb(c)),'[]') FROM asset_content c WHERE asset_id=ANY(all_assets)),
    'versions',(SELECT coalesce(jsonb_agg(to_jsonb(v)),'[]') FROM asset_version v WHERE asset_id=ANY(all_assets)),
    'subscriptions',(SELECT coalesce(jsonb_agg(to_jsonb(u)),'[]') FROM user_asset_subscription u WHERE asset_id=ANY(all_assets)),
    'usage',(SELECT coalesce(jsonb_agg(to_jsonb(u)),'[]') FROM asset_usage u WHERE asset_id=ANY(all_assets)),
    'contributions',(SELECT coalesce(jsonb_agg(to_jsonb(c)),'[]') FROM asset_contribution c WHERE asset_id=ANY(all_assets)),
    'config',(SELECT coalesce(jsonb_agg(to_jsonb(p)),'[]') FROM platform_config p WHERE key IN ('prompt.library.v1','creation.prompt.synopsis-style','brainstorm.synopsis_recipe'))
  ));
  DELETE FROM tianmo_brainstorm_card WHERE id=ANY(old_cards);
  -- Remove only the superseded built-in synopsis assets, not genre strategies or user templates.
  DELETE FROM asset WHERE id=ANY(old_assets);
  SELECT id INTO retained_id FROM asset WHERE type='prompt_template' AND slug='synopsis-awaken-system' ORDER BY id LIMIT 1;
  UPDATE asset SET title='网文爆点简介 · 已确认样例',summary='标签、身份反差、机制词条、限制代价、场面兑现与反转钩子',visibility='public',review_status='approved'
    WHERE id=retained_id;
  INSERT INTO asset_content(asset_id,path,content) SELECT retained_id,'template.md',template_content WHERE retained_id IS NOT NULL
    ON CONFLICT(asset_id,path) DO UPDATE SET content=EXCLUDED.content;
  INSERT INTO platform_config(key,value) VALUES ('brainstorm.synopsis_recipe',template_content),('creation.prompt.synopsis-style',template_content)
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now();
  SELECT value::jsonb INTO library FROM platform_config WHERE key='prompt.library.v1';
  IF library IS NOT NULL THEN
    library := jsonb_set(library,'{templates}',(SELECT coalesce(jsonb_agg(
      CASE WHEN t->>'id'='writing-synopsis-style' THEN t || jsonb_build_object('name','网文爆点简介 · 已确认样例','content',template_content,'isDefault',true,'enabled',true) ELSE t END
      ORDER BY ord),'[]')
      FROM jsonb_array_elements(library->'templates') WITH ORDINALITY AS x(t,ord)
      WHERE NOT EXISTS(SELECT 1 FROM unnest(all_assets) aid WHERE t->>'id'='synopsis-'||aid::text)));
    -- Preserve any route selection but redirect removed imported copies to the sole template.
    library := jsonb_set(library,'{routes}',(SELECT coalesce(jsonb_agg(
      CASE WHEN EXISTS(SELECT 1 FROM unnest(all_assets) aid WHERE r->>'templateId'='synopsis-'||aid::text)
        THEN jsonb_set(r,'{templateId}','"writing-synopsis-style"') ELSE r END ORDER BY ord),'[]')
      FROM jsonb_array_elements(coalesce(library->'routes','[]')) WITH ORDINALITY AS x(r,ord)));
    UPDATE platform_config SET value=library::text,updated_at=now() WHERE key='prompt.library.v1';
  END IF;
END $migration$;
