-- 用户化身按 owner_user_id 唯一；不同用户可以给自己的化身起同一个名字。
-- 原有 agent_user_avatar_uniq 保留，普通角色仍保持 origin + name 唯一。
ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_origin_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS agent_origin_name_non_avatar_uniq
  ON agent(origin, name) WHERE origin <> 'user-avatar';
