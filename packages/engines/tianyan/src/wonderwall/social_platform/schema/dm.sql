-- 私信(密谋线):不进 post/rec 表(不走推荐算法),只有收发双方可见。
-- 按全局硬规则不建外键,跨表由应用层按 user_id 关联。
CREATE TABLE IF NOT EXISTS dm (
    dm_id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id INTEGER NOT NULL,
    receiver_id INTEGER NOT NULL,
    content TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
