-- 拆书范围记录（部分拆解）
--
-- chapterLimit 只拆前 N 章时，这本书并没有拆完：scope_chapters 记本次范围，
-- book_chapters 记全书章数。两列都空 = 全本拆解（历史数据等价于此）。
-- 部分范围拆完的状态是「已暂停」（paused_at 有值、stage 停在设定师），
-- 不是 ready——验收与发布只在全本拆完时发生。

ALTER TABLE book_catalog
  ADD COLUMN IF NOT EXISTS book_chapters  INTEGER,
  ADD COLUMN IF NOT EXISTS scope_chapters INTEGER;
