-- 共创收入记账（多人共创 3d）：一本多写作者的书每有一笔解锁收入，按当时的贡献份额拆成每人一行。
-- 只记账不结算：平台当前不向作者分成（docs/plans/2026-10-01-membership-audit-and-business-proposal.md），
-- 将来平台决定分成时，这本账就是结算依据。
CREATE TABLE IF NOT EXISTS book_revenue_split (
  id         BIGSERIAL PRIMARY KEY,
  trade_id   TEXT NOT NULL,
  book_id    TEXT NOT NULL,
  asset_id   TEXT NOT NULL DEFAULT '',
  user_id    TEXT NOT NULL,
  share_bps  INTEGER NOT NULL CHECK (share_bps BETWEEN 0 AND 10000),
  price      NUMERIC(12,4) NOT NULL DEFAULT 0,
  basis      JSONB NOT NULL DEFAULT '{}'::jsonb,
  status     TEXT NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded','settled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (trade_id, user_id)
);
CREATE INDEX IF NOT EXISTS book_revenue_split_user_idx ON book_revenue_split(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS book_revenue_split_book_idx ON book_revenue_split(book_id, created_at DESC);
