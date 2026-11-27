-- 剧场存储收拢到 PG（docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 0 步 P6）：
-- 自建群的分享 token 原来记在 books/<id>/story/runtime/theater-groups.json，现在跟着会话走。
-- 一个群一个 token：重复点「分享」复用同一条链接。
ALTER TABLE chat_session ADD COLUMN IF NOT EXISTS share_token TEXT;
