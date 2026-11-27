-- 书：元数据与章节索引进 PG，正文与设定文档进对象存储。
--
-- 原来整本书摊在 `books/<id>/`：book.json + chapters/*.md + chapters/index.json
-- + story/**。磁盘是真相源，对象存储只是**跑完一整本才做一次**的快照。
-- 对平台来说这有三个问题：换机器要搬目录、没法按条件查（作品库得逐个读
-- book.json）、误删就没了。
--
-- 现在：书是业务事实 → PG；正文与设定是大内容 → 对象存储。
--
-- 为什么配置整体存 JSONB 而不是一个字段一列：BookConfig 有 writing /
-- creationLoop / fanficMode 这些嵌套结构，而且还在长。每加一个字段一次迁移
-- 是不可持续的。所以**能查的做列**（作品库列表与筛选要用），**完整配置进
-- JSONB**（写回时不丢任何字段）。
CREATE TABLE IF NOT EXISTS book (
  id                 text PRIMARY KEY,
  title              text NOT NULL,
  genre              text NOT NULL DEFAULT '',
  platform           text NOT NULL DEFAULT 'other',
  status             text NOT NULL DEFAULT 'outlining',
  language           text,
  target_chapters    integer NOT NULL DEFAULT 200,
  chapter_word_count integer NOT NULL DEFAULT 3000,
  -- 创作模式（引导 / 剧场 / 互动影游）。作品库按它显示标签、决定点进去去哪。
  creation_mode      text NOT NULL DEFAULT 'guided',
  -- 完整的 BookConfig。上面那些列是它的投影，写入时一起更新。
  config             jsonb NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT book_creation_mode_check
    CHECK (creation_mode IN ('guided', 'conversation', 'film'))
);

CREATE INDEX IF NOT EXISTS book_updated_idx ON book (updated_at DESC, id);

-- 章节索引。正文本身在对象存储（books/<id>/chapters/<file>），这里存
-- 「有哪些章、什么状态、多少字」——作品库的进度、写作循环的下一章号都查它。
CREATE TABLE IF NOT EXISTS book_chapter (
  book_id      text NOT NULL REFERENCES book(id) ON DELETE CASCADE,
  number       integer NOT NULL,
  title        text NOT NULL DEFAULT '',
  status       text NOT NULL DEFAULT 'draft',
  word_count   integer NOT NULL DEFAULT 0,
  -- 正文在对象存储里的相对键（chapters/0001_xxx.md）。
  object_path  text NOT NULL DEFAULT '',
  -- 正文摘要：判断有没有变、要不要重传。
  content_sha256 text NOT NULL DEFAULT '',
  -- 章纲、审计问题、长度告警这些随章走的结构化数据。
  meta         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, number)
);

-- 「下一章是第几章」「写了多少章」都按这个序扫。
CREATE INDEX IF NOT EXISTS book_chapter_order_idx ON book_chapter (book_id, number);
