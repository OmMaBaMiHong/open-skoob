-- 脑洞卡配图：AI 生成题材插画（图文轨道展示用）。
-- 生成异步、允许失败——没有图的卡前端用题材渐变占位，不阻塞出卡。
ALTER TABLE tianmo_brainstorm_card ADD COLUMN IF NOT EXISTS image_url TEXT;
