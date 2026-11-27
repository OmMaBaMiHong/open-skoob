-- 书目来源多维度拆分（2026-10-20 老板拍板）
--
-- 旧 category 把平台和系列耦合在一个值里（qidian_platinum / qidian_12king /
-- fanqie_hit）：平台是一级维度（起点、番茄、七猫……），白金/十二天王/爆款榜
-- 是平台下的二级系列标签，且一本书未来可能同时挂多个榜单系列。
--
--   platform text      一级平台维度：qidian / fanqie / qimao…；用户上传留空
--   series  text[]     二级系列/榜单标签，数组可多值；值沿用旧 category 值
--
-- category 列保留不删（迁移只增不改，老代码兼容），新统计一律走 platform+series。

ALTER TABLE book_catalog ADD COLUMN IF NOT EXISTS platform text NOT NULL DEFAULT '';
ALTER TABLE book_catalog ADD COLUMN IF NOT EXISTS series text[] NOT NULL DEFAULT '{}';

-- 回填：series 原样承接 category 耦合值，platform 按前缀映射。带 platform=''
-- 守卫保证幂等，手工修正过的行不会被覆盖。
UPDATE book_catalog SET platform = 'qidian', series = ARRAY[category]
 WHERE category IN ('qidian_platinum', 'qidian_12king') AND platform = '';
UPDATE book_catalog SET platform = 'fanqie', series = ARRAY[category]
 WHERE category = 'fanqie_hit' AND platform = '';

CREATE INDEX IF NOT EXISTS book_catalog_platform_idx ON book_catalog (platform);
CREATE INDEX IF NOT EXISTS book_catalog_series_idx ON book_catalog USING gin (series);
