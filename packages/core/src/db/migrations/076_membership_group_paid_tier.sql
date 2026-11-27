-- 会员分组区分付费/免费档：Free 套餐订阅（openskoob-free 组）并入同一张表后，
-- 「持有权益」不再等价「是付费会员」——模板下载、模型代开这些付费门必须看 is_paid。
ALTER TABLE membership_group ADD COLUMN IF NOT EXISTS is_paid boolean NOT NULL DEFAULT true;
-- 展示价放宽为 numeric：Free 套餐在中转站是 0.1 名义价，integer 存不下小数。
ALTER TABLE membership_group ALTER COLUMN price TYPE numeric USING price::numeric;
