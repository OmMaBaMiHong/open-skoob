-- 封面。
--
-- 现状：根本没有这个字段。作品库和模板页显示的是**按 id 哈希出来的渐变色块**
-- （LibraryPage 的 coverOf(id) 从 8 个渐变里挑一个）——那不是数据，是装饰。
-- 于是「换封面」这件事无从谈起，用户传了图也没地方放。
--
-- ── 存键不存 URL ──
--
-- cover_key 是**对象存储的键**（covers/book/<id>.webp），不是可访问地址。
-- URL 会随域名、CDN、签名策略变，把它写进业务表，换一次域名就要刷全表；
-- 键不会变，读的时候现签一个短期地址给前端。与流派内容的 blob_key 同一套。
--
-- 空串 = 没设封面，前端回落到那个渐变——不会出现空白格子。
ALTER TABLE book
  ADD COLUMN IF NOT EXISTS cover_key text NOT NULL DEFAULT '';

ALTER TABLE asset
  ADD COLUMN IF NOT EXISTS cover_key text NOT NULL DEFAULT '';
