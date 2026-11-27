-- 天魔采集：定时计划 + 运行队列 + 运行事件流。
--
-- 从 .skoob/tianmo.db（SQLite）迁来。这是个**带租约的作业队列** ——
-- 计划什么时候跑、哪一次跑成了没有、失败了什么时候重试，全是业务事实，
-- 而且天生要跨进程抢占。SQLite 只能靠 BEGIN IMMEDIATE 串行化整个库；
-- 到 PG 这边一条带条件的 UPDATE 就是原子的，抢不到的直接 0 行。
CREATE TABLE IF NOT EXISTS tianmo_schedule (
  id                    TEXT PRIMARY KEY,
  enabled               BOOLEAN NOT NULL,
  timezone              TEXT NOT NULL,
  cron                  TEXT NOT NULL,
  source_ids            JSONB NOT NULL DEFAULT '[]'::jsonb,
  max_items_per_run     INTEGER NOT NULL DEFAULT 10 CHECK (max_items_per_run > 0),
  max_seeds_per_run     INTEGER NOT NULL CHECK (max_seeds_per_run > 0),
  next_run_at           TIMESTAMPTZ NOT NULL,
  last_run_at           TIMESTAMPTZ,
  catch_up_policy       TEXT NOT NULL CHECK (catch_up_policy IN ('latest', 'all', 'none')),
  overlap_policy        TEXT NOT NULL CHECK (overlap_policy IN ('skip', 'allow')),
  max_attempts          INTEGER NOT NULL CHECK (max_attempts > 0),
  retry_backoff_ms      BIGINT NOT NULL CHECK (retry_backoff_ms >= 0),
  freshness_deadline_ms BIGINT NOT NULL CHECK (freshness_deadline_ms > 0)
);
-- 调度器每一跳都问「哪些该跑了」
CREATE INDEX IF NOT EXISTS tianmo_schedule_due_idx ON tianmo_schedule (enabled, next_run_at);

CREATE TABLE IF NOT EXISTS tianmo_run (
  id               TEXT PRIMARY KEY,
  schedule_id      TEXT NOT NULL REFERENCES tianmo_schedule(id) ON DELETE CASCADE,
  scheduled_at     TIMESTAMPTZ NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  attempt          INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  lease_owner      TEXT,
  -- 租约到期时刻（epoch 毫秒）。沿用毫秒而不是 timestamptz：worker 那边比较的是
  -- Date.now()，换成时间戳类型只会在两种表示之间来回转，多一处出错的地方。
  lease_expires_at BIGINT,
  checkpoint       JSONB NOT NULL DEFAULT '{}'::jsonb,
  error            TEXT,
  started_at       TIMESTAMPTZ,
  completed_at     TIMESTAMPTZ,
  retry_at         TIMESTAMPTZ,
  -- 同一个计划的同一个时刻只该有一次运行（补跑与并发入队都靠它幂等）
  UNIQUE (schedule_id, scheduled_at)
);
CREATE INDEX IF NOT EXISTS tianmo_run_schedule_idx ON tianmo_run (schedule_id, scheduled_at DESC);
CREATE INDEX IF NOT EXISTS tianmo_run_status_idx ON tianmo_run (status, scheduled_at DESC);

-- 运行事件流：UI 靠 sequence 游标增量拉「刚才发生了什么」。
CREATE TABLE IF NOT EXISTS tianmo_run_event (
  sequence         BIGSERIAL PRIMARY KEY,
  run_id           TEXT NOT NULL,
  schedule_id      TEXT NOT NULL,
  scheduled_at     TIMESTAMPTZ NOT NULL,
  status           TEXT NOT NULL,
  attempt          INTEGER NOT NULL,
  lease_owner      TEXT,
  lease_expires_at BIGINT,
  checkpoint       JSONB NOT NULL DEFAULT '{}'::jsonb,
  error            TEXT,
  started_at       TIMESTAMPTZ,
  completed_at     TIMESTAMPTZ,
  retry_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tianmo_run_event_run_idx ON tianmo_run_event (run_id, sequence);

/*
 * 事件由**触发器**写，不由应用代码写 —— 和 SQLite 版一样。
 * 状态迁移散在 claim / fail / complete / checkpoint 好几条路径上，
 * 让每条都记得补一条事件，迟早漏一条，而漏掉的那条正是 UI 卡住不动的原因。
 */
CREATE OR REPLACE FUNCTION tianmo_run_event_write() RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO tianmo_run_event (
    run_id, schedule_id, scheduled_at, status, attempt, lease_owner,
    lease_expires_at, checkpoint, error, started_at, completed_at, retry_at
  ) VALUES (
    NEW.id, NEW.schedule_id, NEW.scheduled_at, NEW.status, NEW.attempt, NEW.lease_owner,
    NEW.lease_expires_at, NEW.checkpoint, NEW.error, NEW.started_at, NEW.completed_at, NEW.retry_at
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS tianmo_run_event_after_insert ON tianmo_run;
CREATE TRIGGER tianmo_run_event_after_insert
  AFTER INSERT ON tianmo_run
  FOR EACH ROW EXECUTE FUNCTION tianmo_run_event_write();

-- 只有状态或检查点真的变了才记一条：续租约每几秒一次，记下来纯属刷屏。
DROP TRIGGER IF EXISTS tianmo_run_event_after_update ON tianmo_run;
CREATE TRIGGER tianmo_run_event_after_update
  AFTER UPDATE ON tianmo_run
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.checkpoint IS DISTINCT FROM NEW.checkpoint)
  EXECUTE FUNCTION tianmo_run_event_write();
