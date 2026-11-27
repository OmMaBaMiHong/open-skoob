-- 书的索引目录（locator）：跟着书的记录走。
--
-- 一本书（拆书母本 / 写成的书）在产品里的全部数据——原文、章节索引、知识图谱、
-- RAG 检索块、发布的 Skill——各在各的地方。这里只记**链接**（对象存储键、graph_id、
-- 检索键、Skill 的 slug、索引修订号），不存摘要、不存正文、不存副本。
--
-- 二创书经 book_source_template 找到母本，母本记录上就是它的全部入口。
-- Skill 只指向这条记录，不再内嵌 summary 快照或磁盘路径。
ALTER TABLE tianwang_source ADD COLUMN IF NOT EXISTS locator jsonb;
ALTER TABLE book ADD COLUMN IF NOT EXISTS locator jsonb;
