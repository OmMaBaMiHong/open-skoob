-- 用户助手属于账号；书中档案属于书籍。保留原 ID/UID 及迁移前完整记录。
CREATE TABLE IF NOT EXISTS user_assistant (
  id BIGSERIAL PRIMARY KEY,
  uid TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  persona TEXT NOT NULL DEFAULT '',
  bio TEXT NOT NULL DEFAULT '',
  plot_weight INTEGER NOT NULL DEFAULT 60 CHECK (plot_weight BETWEEN 0 AND 100),
  handle TEXT NOT NULL DEFAULT '',
  behavior TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','draft','archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS user_assistant_book (
  assistant_id BIGINT NOT NULL,
  book_id TEXT NOT NULL,
  weight_override INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (assistant_id, book_id)
);
CREATE TABLE IF NOT EXISTS agent_user_assistant_legacy (
  id BIGINT PRIMARY KEY,
  record JSONB NOT NULL,
  archived_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO agent_user_assistant_legacy(id,record)
SELECT id,to_jsonb(a) FROM agent a WHERE origin='user-avatar'
ON CONFLICT(id) DO NOTHING;

INSERT INTO user_assistant(id,uid,owner_user_id,name,persona,bio,plot_weight,handle,behavior,status,created_at,updated_at)
SELECT id,uid,owner_user_id,name,persona,bio,plot_weight,handle,behavior,status,created_at,updated_at
FROM agent WHERE origin='user-avatar' AND owner_user_id IS NOT NULL
ON CONFLICT(owner_user_id) DO NOTHING;
SELECT setval(pg_get_serial_sequence('user_assistant','id'), GREATEST(COALESCE((SELECT max(id) FROM user_assistant),0),1), EXISTS(SELECT 1 FROM user_assistant));

INSERT INTO user_assistant_book(assistant_id,book_id,weight_override,created_at)
SELECT ab.agent_id,ab.book_id,ab.weight_override,ab.created_at FROM agent_book ab
WHERE EXISTS(SELECT 1 FROM user_assistant ua WHERE ua.id=ab.agent_id)
ON CONFLICT(assistant_id,book_id) DO NOTHING;

-- 不静默截断派生引用；若有历史派生，先迁移该引用再继续。
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM agent child WHERE child.origin <> 'user-avatar'
    AND child.parent_id IN (SELECT id FROM agent WHERE origin='user-avatar')) THEN
    RAISE EXCEPTION 'User assistant migration requires preserving derived agent parent references';
  END IF;
END $$;
DELETE FROM agent_book WHERE agent_id IN (SELECT id FROM agent WHERE origin='user-avatar');
DELETE FROM agent WHERE origin='user-avatar';

-- 名字不是身份。保留已有数字主键和 UID，更新按 UID 冲突匹配。
ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_origin_name_key;
DROP INDEX IF EXISTS agent_origin_name_non_avatar_uniq;
