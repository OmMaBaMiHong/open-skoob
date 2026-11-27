-- 已退款/未扣款成功的交易仍是对账记录；只阻止同一买家资产的活动交易并发。
DROP INDEX IF EXISTS book_unlock_trade_purchase_idx;
CREATE UNIQUE INDEX IF NOT EXISTS book_unlock_trade_active_purchase_idx
  ON book_unlock_trade (asset_id, buyer_user_id)
  WHERE status NOT IN ('failed', 'refunded');
