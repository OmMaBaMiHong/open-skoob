-- 用户的个人信息与平台状态。
--
-- 021 只建了身份与会员镜像，漏了「这个人在平台上长什么样、处于什么状态」。
--
-- ── 两个「头像」不是一回事，别混 ──
--   app_user.avatar_url          这个**人**的账号头像（真人的图）
--   agent(origin='user-avatar')  这个人在故事里的**化身**（能说话的智能体）
-- 前者是账号资料，后者是剧场里的一个角色。化身放 agent 表是因为它真的要和
-- 角色同场发言（剧场、仿真、出场名单读同一张表）；而「这个人」本身不该进
-- agent —— 那张表是为角色设计的，塞进账号信息就成了四不像。
ALTER TABLE app_user
  -- 账号头像。sub2api 有就同步过来，没有就前端按 display_name 生成。
  ADD COLUMN IF NOT EXISTS avatar_url   text NOT NULL DEFAULT '',
  -- 平台侧状态。**与 sub2api 的账号状态分开**：那边封号是账号级的，
  -- 这边可能只是限制在焚决里的行为（比如刷屏被禁言），两者不是一回事。
  ADD COLUMN IF NOT EXISTS status       text NOT NULL DEFAULT 'active',
  -- 从哪来的（password / oauth / api-key）。排查登录问题要用。
  ADD COLUMN IF NOT EXISTS auth_source  text NOT NULL DEFAULT '',
  -- 一句话简介，剧场里点头像能看到。
  ADD COLUMN IF NOT EXISTS bio          text NOT NULL DEFAULT '';

DO $$ BEGIN
  ALTER TABLE app_user ADD CONSTRAINT app_user_status_check
    CHECK (status IN ('active', 'suspended'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
