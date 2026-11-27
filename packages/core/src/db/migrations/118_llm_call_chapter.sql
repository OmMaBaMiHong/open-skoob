-- 成本递减验收口径：每章可计费 token 按章画曲线（docs/product-positioning.md 第四节第 3 条）。
-- 只加列不建表；历史行章号未知，保持 NULL。
ALTER TABLE llm_call_log ADD COLUMN IF NOT EXISTS chapter_number integer;
CREATE INDEX IF NOT EXISTS llm_call_log_book_chapter ON llm_call_log (book_id, chapter_number) WHERE chapter_number IS NOT NULL;
