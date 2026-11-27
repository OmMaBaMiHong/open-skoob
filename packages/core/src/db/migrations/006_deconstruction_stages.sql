-- 拆书状态机 + 专家团入库
--
-- 为什么要这一版：
--   《苟在初圣魔门当人材》1440 章拆了几小时，353 步全部 confirmed、
--   workflow.succeeded，PG 里这行也老老实实写成了 ready——而实际产出是
--   智能体 0 个、关系边 0 条、设定 0 条。**数据库当时挡不住这种行**。
--
-- 这一版做三件事：
--   1. 把 in_progress 这个黑盒拆成 11 档 stage + 阶段内进度，前端能看到
--      「拆章纲 856/1440」而不是一个转了三小时的圈；
--   2. 给 ready 加 CHECK 约束——四样俱全才准写，代码将来被改坏也拦得住；
--   3. 专家团（六师的职责/规则/边界）入库，运行时状态挂得上、前端展示得了。

-- ── 一、拆书状态机 ────────────────────────────────────────────────────────

ALTER TABLE book_catalog
  ADD COLUMN IF NOT EXISTS stage TEXT NOT NULL DEFAULT 'pending'
    CHECK (stage IN ('pending','stored','indexed','graph_ready','chaptering',
                     'outlining','extracting','profiling','auditing','ready','failed')),
  -- 阶段内进度：拆章纲 856/1440、生成智能体 12/21。
  ADD COLUMN IF NOT EXISTS stage_done    INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS stage_total   INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS stage_at      TIMESTAMPTZ,
  -- 失败要带位置和原因，不是干巴巴一个 failed。
  ADD COLUMN IF NOT EXISTS failed_stage  TEXT,
  ADD COLUMN IF NOT EXISTS failed_reason TEXT,
  -- 验收报告：每条门禁的期望值/实际值，前端逐条渲染。
  ADD COLUMN IF NOT EXISTS audit_report  JSONB;

-- ── 二、模板记录的生命周期 ────────────────────────────────────────────────
--
-- asset 行要在 Stage 0 就建（全程有账），但半成品不能出现在公共库里。
-- 加生命周期字段两头兼顾：早建行，对外查询一律带 lifecycle='ready'。

ALTER TABLE asset
  ADD COLUMN IF NOT EXISTS lifecycle TEXT NOT NULL DEFAULT 'ready'
    CHECK (lifecycle IN ('building','ready','failed')),
  -- 写书 / 拆书同一张表，用它区分来源（与 BookTemplateData.origin 对齐）。
  ADD COLUMN IF NOT EXISTS origin TEXT
    CHECK (origin IN ('written','deconstructed'));

DROP INDEX IF EXISTS asset_public_idx;
CREATE INDEX asset_public_idx ON asset (type, created_at DESC)
  WHERE visibility = 'public' AND review_status = 'approved' AND lifecycle = 'ready';

-- ── 三、历史数据回填 ──────────────────────────────────────────────────────
--
-- 必须在加约束之前跑：已有的行若违反新 CHECK，ALTER 会直接失败。
--
-- 《苟在初圣魔门当人材》现在挂着 ready 但 agent_count=0，
-- 正是新约束要拦的那种行——如实改判为失败于「生成智能体」。

UPDATE book_catalog SET
  deconstruction_status = 'failed',
  stage         = 'failed',
  failed_stage  = 'profiling',
  failed_reason = '失败于「设定师」：智能体档案达标率——期望 ≥80%，实际 0/0（该次运行未传入 agentCardFactory，档案一张未生成）'
WHERE deconstruction_status = 'ready' AND agent_count = 0;

-- 其余 ready 的行补齐 stage，未开始的保持 pending。
UPDATE book_catalog SET stage = 'ready'   WHERE deconstruction_status = 'ready'       AND stage = 'pending';
UPDATE book_catalog SET stage = 'failed'  WHERE deconstruction_status = 'failed'      AND stage = 'pending';
UPDATE book_catalog SET stage = 'stored'  WHERE deconstruction_status = 'in_progress' AND stage = 'pending';

-- 已有资产都是拆书产出。
UPDATE asset SET origin = 'deconstructed' WHERE type = 'book' AND origin IS NULL;

-- 模板记录必须跟书目状态一致：书目判了失败，模板就不能还挂着 ready 对外可见。
UPDATE asset a SET lifecycle = 'failed'
  FROM book_catalog b
 WHERE a.type = 'book' AND a.slug = b.slug AND b.stage = 'failed' AND a.lifecycle <> 'failed';

-- ── 四、门禁下沉到数据库 ──────────────────────────────────────────────────

-- ① ready 必须四样俱全：图谱 / 母本 / 模板 / 专家团 + 验收报告。
--    「agent_count = 0 却 ready」在这条约束下插不进去。
ALTER TABLE book_catalog DROP CONSTRAINT IF EXISTS book_catalog_ready_complete;
ALTER TABLE book_catalog ADD CONSTRAINT book_catalog_ready_complete CHECK (
  deconstruction_status <> 'ready' OR (
    graph_id        IS NOT NULL AND
    source_blob_key IS NOT NULL AND
    asset_id        IS NOT NULL AND
    agent_count     > 0
  )
);

-- ② 粗细状态必须自洽：不允许 stage='ready' 而粗状态还是 in_progress。
ALTER TABLE book_catalog DROP CONSTRAINT IF EXISTS book_catalog_stage_consistent;
ALTER TABLE book_catalog ADD CONSTRAINT book_catalog_stage_consistent CHECK (
  (stage = 'pending' AND deconstruction_status = 'not_started') OR
  (stage = 'ready'   AND deconstruction_status = 'ready')       OR
  (stage = 'failed'  AND deconstruction_status = 'failed')      OR
  (stage NOT IN ('pending','ready','failed') AND deconstruction_status = 'in_progress')
);

-- ③ 失败必须说明失败在哪一关。
ALTER TABLE book_catalog DROP CONSTRAINT IF EXISTS book_catalog_failure_located;
ALTER TABLE book_catalog ADD CONSTRAINT book_catalog_failure_located CHECK (
  stage <> 'failed' OR (failed_stage IS NOT NULL AND failed_reason IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS book_catalog_stage_idx
  ON book_catalog (stage, stage_at DESC) WHERE stage NOT IN ('pending','ready');

-- ── 五、专家团入库 ────────────────────────────────────────────────────────
--
-- 六师的定义源在代码里（tianwang/masters.ts，可执行、可单测）；这张表是它的
-- 投影，供前端展示「这一步归谁管、它的规则与边界是什么」，以及给运行时把
-- 进度/失败挂到具体某位师傅身上。由 seedDeconstructionMasters() 幂等同步。

CREATE TABLE IF NOT EXISTS deconstruction_master (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  duty        TEXT NOT NULL,
  -- 该师傅负责推进的 stage（顺序即执行顺序）
  stages      TEXT[] NOT NULL,
  inputs      TEXT[] NOT NULL,
  outputs     TEXT[] NOT NULL,
  rules       TEXT[] NOT NULL,
  boundaries  TEXT[] NOT NULL,
  gates       TEXT[] NOT NULL,
  on_fail     TEXT NOT NULL CHECK (on_fail IN ('stop','retry-then-stop')),
  -- 展示顺序（= 流水线顺序）
  position    INTEGER NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS deconstruction_master_touch ON deconstruction_master;
CREATE TRIGGER deconstruction_master_touch BEFORE UPDATE ON deconstruction_master
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- 门禁清单同样入库：前端要显示「这一关卡在哪条断言上」。
CREATE TABLE IF NOT EXISTS deconstruction_gate (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  master_id  TEXT NOT NULL REFERENCES deconstruction_master(id) ON DELETE CASCADE,
  stage      TEXT NOT NULL,
  severity   TEXT NOT NULL CHECK (severity IN ('hard','soft')),
  position   INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS deconstruction_gate_master_idx
  ON deconstruction_gate (master_id, position);
