-- 多人共创（docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步「编剧室」模式）。
-- 发起人仍是 book.owner_user_id；共创者 / 围观者记在这里。共创者与发起人共同拥有这本书及其资产。
CREATE TABLE IF NOT EXISTS book_member (
  book_id    TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  role       TEXT NOT NULL CHECK (role IN ('co_creator','viewer')),
  invited_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, user_id)
);
CREATE INDEX IF NOT EXISTS book_member_user_idx ON book_member(user_id);

-- 邀请链接：任何共创者都能发；带过期时间，可撤销。token 就是链接本身。
CREATE TABLE IF NOT EXISTS book_invite (
  token      TEXT PRIMARY KEY,
  book_id    TEXT NOT NULL,
  role       TEXT NOT NULL CHECK (role IN ('co_creator','viewer')),
  created_by TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS book_invite_book_idx ON book_invite(book_id);
