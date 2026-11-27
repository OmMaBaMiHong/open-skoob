-- 会话事件的类型索引：committed seq 归因与追加路径的轻量头查询走它。
--
-- 背景：llm 调用归因（max request_committed seq）与事件追加（nextSeq + session_created
-- 存在性判断）此前每次都全量拉会话事件 payload（JSONB）再解析——长会话每写一条事件
-- 先全量读一遍，O(n²) 拖慢流式循环。改成只查 seq/type 后，补这个复合索引让查询走
-- index-only 扫描，不回表碰 payload。
--
-- 幂等；对存量库无害（建索引期间不锁写，CONCURRENTLY 由迁移执行器按需处理）。

CREATE INDEX IF NOT EXISTS agent_session_event_type_seq_idx
  ON agent_session_event (session_id, type, seq);
