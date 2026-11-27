CREATE TABLE trace (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    created_at DATETIME,
    action TEXT,
    info TEXT,
    FOREIGN KEY(user_id) REFERENCES user(user_id)
);
