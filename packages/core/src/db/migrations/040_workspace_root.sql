-- 工作区登记：书之外的产物树（translations / interactive-films / worlds /
-- shorts / covers / dramas / storyboards / uploads）的归属与列表。
--
-- 内容本体在对象存储 <domain>/<domain_id>/<rel>；这里只管「这棵树是谁的、
-- 有哪些、什么时候动的」。首次写入即登记，owner 用 COALESCE 锁定首写人。
CREATE TABLE IF NOT EXISTS workspace_root (
  domain        TEXT NOT NULL,
  domain_id     TEXT NOT NULL,
  owner_user_id TEXT,
  title         TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (domain, domain_id)
);

CREATE INDEX IF NOT EXISTS workspace_root_owner_idx
  ON workspace_root (domain, owner_user_id, updated_at DESC);
