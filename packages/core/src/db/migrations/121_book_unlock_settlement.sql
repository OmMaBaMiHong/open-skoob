-- 一人一书只保留一笔有效购买；先记稳定交易号，再向中转站扣款。
ALTER TABLE book_unlock_trade DROP CONSTRAINT IF EXISTS book_unlock_trade_status_check;
ALTER TABLE book_unlock_trade ADD CONSTRAINT book_unlock_trade_status_check
  CHECK (status IN ('reserved','debit_pending','grant_pending','paid','refund_pending','refund_failed','refunded','failed'));
ALTER TABLE book_unlock_trade ADD COLUMN IF NOT EXISTS debit_attempted_at timestamptz;
ALTER TABLE book_unlock_trade ADD COLUMN IF NOT EXISTS grant_attempted_at timestamptz;
ALTER TABLE book_unlock_trade ADD COLUMN IF NOT EXISTS refund_attempted_at timestamptz;
ALTER TABLE book_unlock_trade ADD COLUMN IF NOT EXISTS refund_started_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS book_unlock_trade_purchase_idx
  ON book_unlock_trade (asset_id, buyer_user_id);
