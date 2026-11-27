-- 个人智能体（用户化身）成长（2026-10-01 老板口径，docs/plans/2026-10-01-personal-agent-and-co-creation.md）：
-- 和书中角色同等待遇——记忆摘要 memoryDigest（含大模型提炼的 evolvedSkills）与进化补充 evolvedProfile
-- 存在这里。归属账号不归属书，所以跨书累积；用户手写的 persona/bio 列不被进化改写。
ALTER TABLE user_assistant ADD COLUMN IF NOT EXISTS profile_extra JSONB NOT NULL DEFAULT '{}'::jsonb;
