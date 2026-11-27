-- 章节草稿行(2026-10-29 老板裁决):正文生成完成立刻进库,status=draft;
-- 结算渲染完整产物包后无条件覆盖落盘;成功后删行。替代 .runtime/chapter-checkpoints 文件检查点。
-- 重试从本行读完整内容重写,不重新调模型;拒绝重写换 generation_revision 即视为新稿。
CREATE TABLE IF NOT EXISTS chapter_draft (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id TEXT NOT NULL,
  chapter_number INTEGER NOT NULL,
  generation_revision TEXT NOT NULL,
  content TEXT NOT NULL,
  input_digest TEXT NOT NULL DEFAULT '',
  simulation JSONB,
  artifacts JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 一章同时只保留一份草稿:重写(新世代)覆盖旧稿,不留多世代副本。
CREATE UNIQUE INDEX IF NOT EXISTS chapter_draft_book_chapter ON chapter_draft(book_id, chapter_number);
