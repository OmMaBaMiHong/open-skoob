-- 智能体的 @句柄。
--
-- 直接动因是读者化身：它此前整卡存在 .skoob/user-agent.json 里，而那份文件
-- 是**全局一份**——实测登录的是 admin@example.com，化身的 owner 却是
-- browseruser5@example.com，两者早就对不上。要把它并回 agent 表，卡上其余
-- 字段都有去处（style→behavior，enabled→status），只差这个句柄。
--
-- 加在 agent 而不是只给化身单开一张表：句柄对任何智能体都成立——剧场里
-- @某个角色说话是同一个需求。给化身单开表就会重演「图谱一份、名册一份」
-- 那个错误：同一个东西写两处，迟早只写一半。
ALTER TABLE agent
  ADD COLUMN IF NOT EXISTS handle text NOT NULL DEFAULT '';

-- 句柄要能唯一定位一个人，否则 @ 谁都不知道指谁。
-- 部分索引：只约束非空的，历史数据（一律空串）不受影响。
CREATE UNIQUE INDEX IF NOT EXISTS agent_handle_uniq
  ON agent (handle) WHERE handle <> '';
