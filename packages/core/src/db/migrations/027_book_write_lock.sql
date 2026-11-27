-- 跨机器的写锁。
--
-- 现有的写锁是**本机文件锁**（books/<id>/.write.lock + 进程内 Map）：
-- 一台机器一个进程内有效，起第二个实例就完全失效——两边能同时写同一本书，
-- 互相覆盖。这一条是「加机器」这件事的硬阻塞。
--
-- ── 为什么是租约表而不是 advisory lock ──
--
-- pg_advisory_lock 绑在**连接**上：要一直占住那个连接直到释放。而写一章
-- 要几分钟，连接池默认才 10 个，几本书并行就把池占干，其他请求全排队。
-- 租约表不占连接：拿锁是一次 INSERT，之后靠心跳续期。
--
-- ── 过期判定与文件锁同口径 ──
--
-- 心跳 30s、租约 3 分钟（见 state/manager.ts 的 BOOK_LOCK_*）。进程被 kill -9
-- 时没人来释放，靠心跳过期让下一个人接手——所以「过期」必须比心跳宽出几倍，
-- 否则一次 GC 停顿就会让两个进程都认为自己持有锁。
CREATE TABLE IF NOT EXISTS book_write_lock (
  book_id      text PRIMARY KEY,
  -- 谁持有。释放时要求 token 一致：否则 A 超时被 B 接管后，A 醒来会把 B 的锁删掉。
  token        text NOT NULL,
  -- 排查用：哪台机器的哪个进程。不参与判定。
  holder       text NOT NULL DEFAULT '',
  acquired_at  timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now()
);
