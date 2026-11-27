-- 单机游玩的世界图（实体 / 关系 / 状态槽 / 事件）。
--
-- 从「每个 run 一个 SQLite 文件」（.skoob/worlds/<worldId>/runs/<runId>/play.db，
-- 外加一份 JSON 兜底实现）迁来。同一个东西两套实现是迟早要漂的；而且落在
-- 某台机器的目录里，意味着玩家的世界跟着那台机器走。
--
-- 整图存一个 JSONB：这张图是**一次游玩会话的全部状态**，读写永远是整份
-- （reducer 在内存里改，边界上进出一次），拆成四张表只会换来四次 join。
CREATE TABLE IF NOT EXISTS play_graph (
  world_id   TEXT NOT NULL,
  run_id     TEXT NOT NULL,
  snapshot   JSONB NOT NULL DEFAULT '{"entities":[],"edges":[],"stateSlots":[],"events":[]}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (world_id, run_id)
);

-- 「这个世界有哪些存档」是列表页的查询
CREATE INDEX IF NOT EXISTS play_graph_world_idx ON play_graph (world_id, updated_at DESC);
