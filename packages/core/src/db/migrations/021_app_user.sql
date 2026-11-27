-- 用户：身份从 sub2api 同步，业务形态我们自己管。
--
-- 现状是**单用户假设写死在文件里**：登录态在 .skoob/client-auth.json，
-- 读者化身在 .skoob/user-agent.json —— 各一份，换个人登录就串了
-- （实测：登录的是 admin@example.com，化身的 owner 却是
--  browseruser5@example.com，两者早就对不上）。
--
-- ── 边界：谁拥有什么 ──
--
-- sub2api 拥有：账号、密码、余额、充值、支付、并发配额。**我们不复制这些**
--   —— 余额抄一份就会漂，而钱的事漂了是事故。要用就实时问它。
--
-- 我们拥有：这个人在焚决里的业务形态 —— 读者化身、偏好、创作了哪些书、
--   参与了哪些剧场。这些 sub2api 不认识，也不该让它认识。
--
-- 中间地带是**会员状态**：真相在 sub2api，但每次门禁都去问它太贵
-- （一次创作流程能打十几发）。所以这里存一份带时效的镜像，只用于判定，
-- 过期就当非会员——宁可让人多点一次刷新，也不要让过期会员一直用下去。
CREATE TABLE IF NOT EXISTS app_user (
  -- sub2api 的用户 id。跨库不建外键，只作逻辑关联（与 agent/asset 同一处理）。
  id                 text PRIMARY KEY,
  email              text NOT NULL DEFAULT '',
  username           text NOT NULL DEFAULT '',
  -- sub2api 的角色（admin / user…）。做平台侧权限判断用。
  role               text NOT NULL DEFAULT 'user',

  -- ── 会员镜像（真相在 sub2api，这里是带时效的判定缓存）──
  is_member          boolean NOT NULL DEFAULT false,
  member_plan        text,
  member_expires_at  timestamptz,
  -- 这份镜像什么时候同步的。太旧就别信，重新去问。
  member_synced_at   timestamptz,

  -- ── 我们自己的业务形态 ──
  -- 显示名：用户在剧场里想叫什么。空则回落 username / email 前缀。
  display_name       text NOT NULL DEFAULT '',
  -- 偏好（界面语言、默认创作模式、通知开关…）。会长，所以进 JSONB
  -- 而不是一个字段一列——理由同 book.config。
  preferences        jsonb NOT NULL DEFAULT '{}'::jsonb,

  first_seen_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at       timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS app_user_email_idx ON app_user (email);
CREATE INDEX IF NOT EXISTS app_user_seen_idx  ON app_user (last_seen_at DESC);

-- 读者化身：**就是一条 agent**，不另起一张表。
--
-- 化身和角色本来是同一种东西——都是能在剧场里说话的智能体，只是化身的
-- 主人是真人。给它单开一张表，就会重演「图谱一份、名册一份」那个错误：
-- 同一个东西写两处，迟早只写一半。
--
-- agent 表本来就留了 owner_user_id（NULL = 公共卡），这里只是把它用起来：
--   owner_user_id IS NULL  公共卡（天魔采集的那批）
--   owner_user_id = <uid>  某个人的私有卡；其中 origin='user-avatar' 的是化身
--
-- 一人一个化身：部分唯一索引挡住重复，而不是靠应用层自觉。
CREATE UNIQUE INDEX IF NOT EXISTS agent_user_avatar_uniq
  ON agent (owner_user_id)
  WHERE origin = 'user-avatar';
