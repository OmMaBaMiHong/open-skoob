-- workflow_streams.execution_host 补进迁移链。
--
-- c1961ada（2026-10-16，开发数据源切换）给 workflow_streams 加 execution_host 时只写在
-- PgWorkflowEventStore.migrate() 的运行时 DDL 里，没进任何迁移文件——生产由 server 启动时
-- 调 migrate() 补上，但只跑迁移文件的环境（独立 catalog schema 的测试、全新库）就缺这列，
-- append()/claim() 一读 execution_host 直接报 column does not exist（18 个云端续写/删除用例
-- 因此全红）。056/148 给这张表加列走的都是迁移文件，这里回到同一惯例。
--
-- 与 pg-event-store.ts migrate() 里的语句逐字相同、全部幂等：已补过列的库重放无副作用。
ALTER TABLE workflow_streams ADD COLUMN IF NOT EXISTS execution_host text NOT NULL DEFAULT 'shared';
ALTER TABLE workflow_streams ALTER COLUMN execution_host SET DEFAULT coalesce(nullif(current_setting('skoob.execution_host', true), ''), 'shared');
CREATE INDEX IF NOT EXISTS workflow_streams_execution_due ON workflow_streams(execution_host, status, next_run_at);
