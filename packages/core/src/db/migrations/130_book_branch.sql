-- 支线（多人共创 3c，docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步）：
-- 从正史最新一章拉出的一本新书；支线作者独立写，之后可以申请并入正史（走编剧室评审）。
-- 只支持「快进」并入：正史仍停在分叉那一章时，支线写的章节接到正史后面。
CREATE TABLE IF NOT EXISTS book_branch (
  branch_book_id TEXT PRIMARY KEY,
  canon_book_id  TEXT NOT NULL,
  fork_chapter   INTEGER NOT NULL CHECK (fork_chapter >= 0),
  created_by     TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','merging','merged','abandoned')),
  merged_until   INTEGER,
  merged_at      TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS book_branch_canon_idx ON book_branch(canon_book_id, created_at DESC);
