-- 分享令牌通用化：作品（写书作品库）复用同一张分享令牌表。
--
-- source 标记令牌指向谁：deconstruction=拆书资产（原语义，slug=拆书记录号），
-- book=写书作品（slug=book.id）。asset_id 对 book 来源无意义，填 0 占位
-- （列 NOT NULL，不动老结构）。同一张表两个来源，token 形状与匿名校验完全一致。
ALTER TABLE decon_share_token
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'deconstruction';
