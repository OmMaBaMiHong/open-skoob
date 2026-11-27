-- 书的归属。
--
-- 这是多用户改造里最后一块没盖到的：前面把「存成全局文件」的东西都按人拆开了，
-- 却漏了「已经在库里、但查的时候不按人」。实测 book 表连归属列都没有，
-- listBookRows() 是 `SELECT * FROM book` —— A 写的书，B 登录后在作品库里全看得到。
--
-- 拆书目录那边有 uploaded_by，只是查的时候没用上（见 book_catalog）。
--
-- ── NULL 的含义：无主 ──
--
-- 不给历史数据硬塞一个 user_id：这台机器上的书是谁的，只有人知道。NULL 表示
-- 「还没认领」，列表里对谁都不显示——比默认归给某个人安全。用
-- `npm run books:claim -- <userId>` 一次性认领。
ALTER TABLE book
  ADD COLUMN IF NOT EXISTS owner_user_id text;

-- 作品库按人列，按更新时间排。
CREATE INDEX IF NOT EXISTS book_owner_idx ON book (owner_user_id, updated_at DESC);

-- 拆书目录同理：uploaded_by 早就有了，加索引让「我的拆书」列得动。
CREATE INDEX IF NOT EXISTS book_catalog_uploader_idx ON book_catalog (uploaded_by);
