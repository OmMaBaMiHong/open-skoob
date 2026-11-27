-- 会员权益分组补展示字段：定价页文案与展示价由 Admin 直接配置。
-- 全部可空/带默认值，只影响展示；授权判断仍只认 entitlements + enabled。
ALTER TABLE membership_group ADD COLUMN IF NOT EXISTS plan_code text;
ALTER TABLE membership_group ADD COLUMN IF NOT EXISTS tagline text;
ALTER TABLE membership_group ADD COLUMN IF NOT EXISTS price integer;
ALTER TABLE membership_group ADD COLUMN IF NOT EXISTS unit text;
ALTER TABLE membership_group ADD COLUMN IF NOT EXISTS benefits text[] NOT NULL DEFAULT '{}';
ALTER TABLE membership_group ADD COLUMN IF NOT EXISTS featured boolean NOT NULL DEFAULT false;
