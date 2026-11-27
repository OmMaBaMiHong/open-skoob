-- Skoob / GaoTK 已核实的稳定分组，依据 docs/platform-access-implementation-2026-09-09.md。
-- 执行前确认目标确实使用这些分组；不是通用数据库迁移或套餐 ID。
-- 只补缺失项，不覆盖管理员已修改/禁用的配置；可重复执行。
-- 2026-09-16 起 membership_group 增加定价页展示字段（plan_code/tagline/price/unit/benefits/featured）：
--   已存在但从未认领套餐位的分组，首次补上套餐位与展示文案；管理员一旦改过（plan_code 非空/置空由 Admin 决定）就不再动。
BEGIN;
INSERT INTO membership_group (group_id, name, entitlements, enabled, plan_code, tagline, price, unit, benefits, featured)
VALUES
  (12, '焚决会员-月卡', ARRAY['hot_news.adapt','world.simulate','deai.rewrite'], true, 'month',
   '把第一本书交给 Agent 工厂', 30, '/月',
   ARRAY[
     '全自动创作 · 六师 Agent 从意图卡、大纲到正文一路托管',
     '天魔脑洞与扫榜 · 选题灵感不断供',
     '大神模板与拆书 · 按权益解锁增强创作能力',
     '天衍仿真 · 按任务配置分阶段推演世界',
     '天工检测与改写 · 检出 AI 味，改写建议供你定稿'
   ], false),
  (13, '焚决会员-季卡', ARRAY['hot_news.adapt','world.simulate','deai.rewrite'], true, 'quarter',
   '让正在爆的热点，变成你的稿子', 90, '/季',
   ARRAY[
     '月卡全部权益',
     '热点新闻改编 · 订阅期内，把正在发生的热点改编成你的小说'
   ], false),
  (14, '焚决会员-年卡', ARRAY['hot_news.adapt','world.simulate','deai.rewrite'], true, 'year',
   '长期职业写手的标配', 360, '/年',
   ARRAY[
     '季卡全部权益',
     '热点新闻改编 · 整年可用，长期追热点',
     'Token 用量与模型费用按中转站规则结算，创作不打烊'
   ], true)
ON CONFLICT (group_id) DO UPDATE
  SET plan_code = EXCLUDED.plan_code,
      tagline = EXCLUDED.tagline,
      price = EXCLUDED.price,
      unit = EXCLUDED.unit,
      benefits = EXCLUDED.benefits,
      featured = EXCLUDED.featured
  WHERE membership_group.plan_code IS NULL;
COMMIT;
