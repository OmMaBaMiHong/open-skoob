-- 自动恢复排队要有预算：连续恢复超过上限转 interrupted 交用户，不再无限循环。
-- 正常终态（成功/失败/停止）清零——下一次执行重新计数。
ALTER TABLE agent_run ADD COLUMN IF NOT EXISTS recovery_count integer NOT NULL DEFAULT 0;
