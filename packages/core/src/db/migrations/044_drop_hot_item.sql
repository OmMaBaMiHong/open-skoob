-- tianmo_hot_item 与 hotboard_snapshot(PG,每10分钟封榜落库,items jsonb) 冗余——
-- 首页榜单/聚合/搜索统一读快照表；条目级数据不再双写。
DROP TABLE IF EXISTS tianmo_hot_item;
