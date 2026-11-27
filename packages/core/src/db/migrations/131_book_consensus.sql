-- 全员确认卡（多人共创 3d）：删书、移除成员、公开发布 / 定价这类不可逆、影响所有人的操作，
-- 在多写作者的书上要全体写作者同意才执行；任一人反对即作废，7 天没凑齐也作废。
CREATE TABLE IF NOT EXISTS book_consensus_request (
  id           BIGSERIAL PRIMARY KEY,
  book_id      TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('delete_book','remove_member','publish')),
  payload      JSONB NOT NULL DEFAULT '{}'::jsonb,
  requested_by TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired','executed','failed')),
  reason       TEXT NOT NULL DEFAULT '',
  expires_at   TIMESTAMPTZ NOT NULL,
  decided_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 同一本书同一类动作（同一目标）同时只有一张进行中的卡。
CREATE UNIQUE INDEX IF NOT EXISTS book_consensus_pending_uniq
  ON book_consensus_request(book_id, action, (payload->>'target')) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS book_consensus_vote (
  request_id BIGINT NOT NULL,
  user_id    TEXT NOT NULL,
  choice     TEXT NOT NULL CHECK (choice IN ('approve','reject')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id, user_id)
);
