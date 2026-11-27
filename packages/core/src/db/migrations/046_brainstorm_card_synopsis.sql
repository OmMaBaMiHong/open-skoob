-- 脑洞卡 v2：小说式简介（用户裁决 2026-09-09——卡片要有书名+简介，故事性完整、贴小说）。
-- 生成异步允许缺失：老卡 synopsis 为空时前端回退显示前提（premise）。
ALTER TABLE tianmo_brainstorm_card ADD COLUMN IF NOT EXISTS synopsis TEXT;
