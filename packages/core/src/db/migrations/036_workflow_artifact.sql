-- 工作流产物进库 + 工作流认主。
--
-- ── 原来是什么样 ──
--
-- 事件已经在 PG 里（workflow_streams / workflow_events），产物却在磁盘上，
-- 而且挂了**两个根**：创作七步写 `.skoob/workflows/artifacts/`，
-- 天王索引写 `.skoob/workflow-artifacts/`——同一个 ArtifactStore，两个构造参数。
--
-- 更糟的是事件里记的是**绝对路径**：
--   "path": "/Users/wade/work-space/skoob/.skoob/workflows/artifacts/creation-…/intent.json"
-- 换台机器、换个用户，这些事件指向的文件全都不存在。这比纯磁盘还糟——
-- 它看起来是入库了的。
--
-- ── 现在 ──
--
-- 产物本体进对象存储（`workflow-artifacts/<workflowId>/<stepId>/<相对路径>`），
-- 事件与本表记的是**对象键**，不是本机路径。
--
-- ── 工作流认主 ──
--
-- workflow_streams 此前没有归属字段：谁跑的工作流、谁能看见它的产物，
-- 数据层答不上来。补 owner_user_id（可空：后台工厂跑的没有人）。

-- 工作流三张表原来由 pg-event-store.migrate() 建（第二套 schema 定义）。
-- 在这里补一份 IF NOT EXISTS 的定义，迁移文件才是唯一真相源。
CREATE TABLE IF NOT EXISTS workflow_streams (
  workflow_id text PRIMARY KEY,
  version     integer NOT NULL CHECK (version >= 0)
);

ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS owner_user_id TEXT;
CREATE INDEX IF NOT EXISTS idx_workflow_streams_owner
  ON workflow_streams (owner_user_id) WHERE owner_user_id IS NOT NULL;

-- 产物索引。
--
-- 事件里也有一份（step.output-written 的 artifacts），但那是**历史**：
-- 要回答「这个工作流现在有哪些产物」「删掉它要清哪些对象」，
-- 得把 544 条事件重放一遍。这张表是当前状态，重放不动它。
CREATE TABLE IF NOT EXISTS workflow_artifact (
  workflow_id    TEXT NOT NULL REFERENCES workflow_streams(workflow_id) ON DELETE CASCADE,
  step_id        TEXT NOT NULL,
  artifact_id    TEXT NOT NULL,
  kind           TEXT NOT NULL,
  -- 对象存储的键，不是本机路径。
  object_key     TEXT NOT NULL,
  sha256         TEXT NOT NULL,
  size_bytes     BIGINT NOT NULL CHECK (size_bytes >= 0),
  schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workflow_id, step_id, artifact_id)
);

CREATE INDEX IF NOT EXISTS idx_workflow_artifact_workflow
  ON workflow_artifact (workflow_id);
