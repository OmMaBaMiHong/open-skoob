-- 台账云端唯一（2026-11-18）：客户端本地跑拆书，完成/公开事实上报云端验证行，
-- 云端领奖只读这些事实，不再 join 客户端才有的 tianwang_source/book_catalog/asset。
ALTER TABLE predefined_book_verification
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS public_at TIMESTAMPTZ;