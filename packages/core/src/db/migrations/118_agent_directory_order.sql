-- 名册先按UID分页；覆盖排序与归属，分页前不读取画像的TOAST长文。
CREATE INDEX IF NOT EXISTS agent_directory_order_idx
  ON agent (plot_weight DESC, name ASC, uid ASC)
  INCLUDE (owner_user_id, origin);
