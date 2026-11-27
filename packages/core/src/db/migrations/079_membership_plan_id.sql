-- 购买目标与展示周期分开：同为月卡的不同档位必须购买各自的中转站套餐。
ALTER TABLE membership_group ADD COLUMN IF NOT EXISTS plan_id bigint CHECK (plan_id > 0);
