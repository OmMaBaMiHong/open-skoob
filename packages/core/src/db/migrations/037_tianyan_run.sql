-- 天衍仿真运行进库。
--
-- ── 原来是什么样 ──
--
-- 每次仿真一个目录 `.skoob/tianyan-runs/<simId>/`，里面四样：
--   run_state.json          实时进度，前端轮询就读它
--   trajectory.json         跑完的完整轨迹
--   world-guidance.md       世界导引
--   <platform>.db           SQLite，每个平台一个（帖子与互动）
-- 外加 `simulations/<simId>/` 下的画像产物。**没有任何归属字段**：
-- 谁跑的、谁能看，数据层答不上来。
--
-- 于是有了这种代码（server.ts 两处）：
--   把 runs 目录整个扫一遍，按 mtime 挑最新的 trajectory.json 当"最近一次推演"
-- ——B 用户的仪表盘会显示 A 用户的推演结果。这是四个磁盘桶里唯一真正
-- 违反用户隔离的一处，而它看起来只是个"取最新"。
--
-- ── 现在 ──
--
-- 运行是**业务事实**（谁在什么时候跑了什么、跑到哪一步、产出了什么），进 PG。
-- 仿真过程中的 SQLite 与中间文件仍是**临时工作区**：那是引擎跑起来要的东西，
-- 跑完就没用了，落在系统临时目录，不再留在仓库里。
--
-- 换句话说：**要留的东西进库，跑起来要的东西进 /tmp**。

CREATE TABLE IF NOT EXISTS tianyan_run (
  -- 与目录名 / simulation_id 同一口径。
  run_id        TEXT PRIMARY KEY,
  owner_user_id TEXT,
  book_id       TEXT NOT NULL DEFAULT '',
  -- pending | running | completed | failed
  status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','running','completed','failed')),
  -- 仿真阶段：世界观前、卷纲前、章前……用来区分同一本书的多次推演。
  stage         TEXT NOT NULL DEFAULT '',
  -- 实时进度（原 run_state.json）。前端轮询读它。
  run_state     JSONB,
  -- 完整轨迹（原 trajectory.json）。行为事件、转折点都在里面。
  trajectory    JSONB,
  -- 导演事件（原 director_events.json / director_events_history.json）。
  director_events JSONB,
  -- 世界导引（原 world-guidance.md）。
  guidance      TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 「这本书最近一次推演」是热查询（仪表盘、卷纲前注入）。
CREATE INDEX IF NOT EXISTS idx_tianyan_run_book
  ON tianyan_run (book_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tianyan_run_owner
  ON tianyan_run (owner_user_id, updated_at DESC) WHERE owner_user_id IS NOT NULL;
