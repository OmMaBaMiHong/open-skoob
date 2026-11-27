-- 最后一批「写死在文件里的单用户假设」：自动创作工厂的开关与任务、天衍预配置。
--
-- 现状：
--   .skoob/factory-config.json   自动创作开关 + 排程（全局一份）
--   .skoob/factory-tasks.json    自动创作任务列表（全局一份）
--   .skoob/tianyan-preset.json   剧情方向 / 命运风格（全局一份）
--
-- 都是**每个人自己的东西**，全局一份的后果和 secrets.json 同源：张三开了
-- 自动创作，李四登录后看到的是张三的任务列表；李四改一下剧情方向，张三
-- 正在跑的书跟着换了走向。
--
-- ── 为什么偏好用一张 KV 表，任务单独建表 ──
--
-- 偏好是「一人一份的小设置」，字段还会随功能增加（今天 autoTianmo，明天
-- 别的开关）。每加一个就改表结构不划算，所以用 (user_id, scope) → jsonb。
--
-- 任务不是设置：它有生命周期（queued→running→succeeded/failed）、要按状态
-- 和用户查、还要和 book/loop 关联。塞进 jsonb 就查不动了，所以给它真实的列。
CREATE TABLE IF NOT EXISTS user_preference (
  -- app_user.id。跨库不建外键（与 agent/asset 同一处理），只作逻辑关联。
  user_id     text NOT NULL,
  -- 偏好域：'factory'（自动创作）| 'tianyan'（天衍预配置）| 将来更多。
  -- 分域而不是一个大对象：两块设置各自读写，合在一起会互相覆盖。
  scope       text NOT NULL,
  value       jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, scope)
);

CREATE TABLE IF NOT EXISTS factory_task (
  -- 沿用原来的 `task_<毫秒时间戳>`：前端和日志里到处是它，换 id 形态没有收益。
  id            text PRIMARY KEY,
  user_id       text NOT NULL,
  name          text NOT NULL DEFAULT '',
  genre         text NOT NULL DEFAULT '',
  -- 用户自填的灵感；空则回落到 seed 或任务名（优先级见 /factory/tasks/:id/run）。
  inspiration   text NOT NULL DEFAULT '',
  template_ids  text[] NOT NULL DEFAULT '{}',
  -- 执行深度：'title'（只到书名简介）| 'full'（整本）。
  stop_at       text NOT NULL DEFAULT 'full',
  auto_confirm  boolean NOT NULL DEFAULT false,
  status        text NOT NULL DEFAULT 'queued',
  -- 跑到哪一步了，用于前端展示进度。
  current_step  text NOT NULL DEFAULT '',
  seed_id       text,
  book_id       text,
  loop_id       text,
  error         text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- 列表页按人查、按新到旧排。
CREATE INDEX IF NOT EXISTS factory_task_user_idx ON factory_task (user_id, created_at DESC);
