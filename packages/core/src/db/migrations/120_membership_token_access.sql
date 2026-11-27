-- 基础 AI 功能登录按量可用；全自动另收会员能力费。保留模板/模型代开限制。
-- 只执行一次，备份运营配置与文案；重跑不会覆盖管理员后来保存的策略。
DO $$
DECLARE patch jsonb := '{"novel.orchestrated":"login","novel.auto":"member:any","scan.report":"login","hotnews.adapt":"login","deai.check":"login","deai.rewrite.tool":"login"}';
BEGIN
  IF EXISTS (SELECT 1 FROM platform_config WHERE key='membership.token-access.before-20261001') THEN RETURN; END IF;
  INSERT INTO platform_config(key,value) VALUES ('membership.token-access.before-20261001',
    jsonb_build_object('configs',(SELECT jsonb_object_agg(key,value) FROM platform_config WHERE key IN
      ('membership.feature-mapping.v1','membership.free-plan.v1','membership.member-benefits.v1')),
      'groupBenefits',(SELECT jsonb_agg(jsonb_build_object('groupId',group_id,'benefits',benefits)) FROM membership_group))::text);

  INSERT INTO platform_config(key,value) VALUES ('membership.feature-mapping.v1',patch::text)
    ON CONFLICT(key) DO UPDATE SET value=(platform_config.value::jsonb || patch)::text,updated_at=now();

  UPDATE platform_config SET value=(value::jsonb || jsonb_build_object(
    'tagline','注册即用，基础 AI 功能按模型用量计费',
    'footnote','脑洞改写、扫榜、AI 检测与正文改写无需会员；模型用量单独计费，全自动与仿真需会员。'))::text,updated_at=now()
    WHERE key='membership.free-plan.v1';

  UPDATE membership_group SET benefits=ARRAY(
    SELECT CASE
      WHEN line LIKE '全自动写书 · %' THEN '全自动写书 · 跳过逐步确认，从脑洞、大纲到正文自动推进'
      WHEN line LIKE '仿真与热点改编 · %' THEN '仿真模拟 · 推演角色互动与剧情发展'
      ELSE line END
    FROM unnest(benefits) WITH ORDINALITY AS b(line,n)
    WHERE line NOT LIKE '天工检测与改写 · %' AND line NOT LIKE '天工检测 · %'
      AND line NOT LIKE '扫榜与热点改编 · %' AND line NOT LIKE '扫榜改编 · %'
    ORDER BY n),updated_at=now()
    WHERE EXISTS (SELECT 1 FROM unnest(benefits) AS line WHERE line LIKE '全自动写书 · %'
      OR line LIKE '仿真与热点改编 · %' OR line LIKE '天工检测与改写 · %' OR line LIKE '天工检测 · %'
      OR line LIKE '扫榜与热点改编 · %' OR line LIKE '扫榜改编 · %');

  -- 历史速览把已有免费拆书/封面也写成会员权益；采用已授权范围内的准确说明。
  UPDATE platform_config SET value='["全自动写书 · 跳过逐步确认，自动推进创作","仿真模拟 · 推演角色互动与剧情发展","官方模板 · 使用会员模板与 Skill"]',updated_at=now()
    WHERE key='membership.member-benefits.v1' AND value::jsonb =
      '["全自动写书 · 一句话脑洞，六师 Agent 编排成书","大神模板 · 天王模板库，照着爆款写","八师拆书 · 把大神结构拆成你的创作资产","AI 封面 · 天工生图，书封一键出","天工检测 · 检 AI 味、一键改写"]'::jsonb;

  -- 已保存的运营速览也可能使用新版措辞；只移除本次已开放的权益。
  UPDATE platform_config SET value=(SELECT COALESCE(jsonb_agg(line ORDER BY n),'[]'::jsonb)::text
    FROM jsonb_array_elements_text(value::jsonb) WITH ORDINALITY AS b(line,n)
    WHERE line NOT LIKE '天工检测与改写 · %' AND line NOT LIKE '天工检测 · %'
      AND line NOT LIKE '扫榜与热点改编 · %' AND line NOT LIKE '扫榜改编 · %'),updated_at=now()
    WHERE key='membership.member-benefits.v1' AND jsonb_typeof(value::jsonb)='array';
END $$;
