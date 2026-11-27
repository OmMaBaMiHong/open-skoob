-- 工作流事件日志：从本地 SQLite 迁到 Postgres
--
-- 这是工作流的唯一事实来源——拆到第几批、哪步失败、恢复过几次，全在这里。
-- 原来在 `.skoob/workflow.db`（node:sqlite），单机文件：换台机器接不上，
-- 多进程抢不到 lease，网页端/APP 用平台环境那条路走不通。
--
-- 【data_json 为什么是 text 而不是 jsonb】
-- 工作流计划（含每步的 input）就存在 `workflow.created` 事件里，而步骤指纹是
-- `sha256(JSON.stringify(step.input))`。jsonb 会重排键顺序、规范化数字与空白，
-- 读回来再 stringify 得到的字节和写进去的不一样 —— 指纹全变，已完成步骤的
-- 缓存全部失效，等于整个工作流重跑。
-- 事件日志要的是**逐字节不变**，不是可查询性；真需要按字段查再另建投影表。

CREATE TABLE IF NOT EXISTS workflow_streams (
  workflow_id text PRIMARY KEY,
  version     integer NOT NULL CHECK (version >= 0)
);

CREATE TABLE IF NOT EXISTS workflow_events (
  event_id       text PRIMARY KEY,
  workflow_id    text NOT NULL REFERENCES workflow_streams(workflow_id),
  sequence       integer NOT NULL CHECK (sequence > 0),
  type           text NOT NULL,
  occurred_at    text NOT NULL,
  data_json      text NOT NULL,
  causation_id   text,
  correlation_id text,
  UNIQUE (workflow_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_workflow_events_stream
  ON workflow_events (workflow_id, sequence);
CREATE INDEX IF NOT EXISTS idx_workflow_events_correlation
  ON workflow_events (correlation_id) WHERE correlation_id IS NOT NULL;

-- lease：同一工作流同一时刻只允许一个进程推进。
-- lease_expires_at 是毫秒时间戳（bigint），与原实现一致 —— 进程被 kill 时
-- 来不及释放，靠过期回收。
CREATE TABLE IF NOT EXISTS workflow_leases (
  workflow_id      text PRIMARY KEY REFERENCES workflow_streams(workflow_id),
  owner_id         text NOT NULL,
  lease_expires_at bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workflow_leases_owner
  ON workflow_leases (owner_id);
