-- 拆书暂停
--
-- 为什么不加一个 'paused' 阶段：阶段表示「拆到哪了」，暂停是**正交**的另一件事
-- ——一本书可以在纪事师那关暂停，恢复后仍然从纪事师继续。把暂停塞进阶段词表，
-- 就得为每个阶段各配一个暂停态，而且恢复时还要反推回原阶段。
--
-- 所以单开一列：stage 记录进度，paused_at 记录「有没有被叫停」。
ALTER TABLE book_catalog
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;

COMMENT ON COLUMN book_catalog.paused_at IS
  '用户叫停的时刻；NULL = 未暂停。与 stage 正交：暂停不改变拆到哪一关。';

-- 找「正在跑或被暂停」的书要快：列表页每 10 秒扫一次。
CREATE INDEX IF NOT EXISTS book_catalog_paused_idx
  ON book_catalog (paused_at) WHERE paused_at IS NOT NULL;
