-- 短篇小说：元数据进 PG，正文仍在数据目录 shorts/<story_id>/（与书表同哲学——
-- 「能查的做列，大内容放文件」）。story_id 是磁盘目录名（幂等续跑键），
-- 正文/大纲/推演素材都在那个目录里，表只存定位与状态。
CREATE TABLE IF NOT EXISTS short_story (
  id                BIGSERIAL PRIMARY KEY,
  owner_user_id     TEXT NOT NULL,
  story_id          TEXT NOT NULL UNIQUE,
  title             TEXT NOT NULL DEFAULT '',
  language          TEXT NOT NULL DEFAULT 'zh' CHECK (language IN ('zh','en')),
  chapter_count     INTEGER NOT NULL DEFAULT 12,
  chars_per_chapter INTEGER NOT NULL DEFAULT 1000,
  -- generating / succeeded / failed（失败原因在 error 列）
  status            TEXT NOT NULL DEFAULT 'generating' CHECK (status IN ('generating','succeeded','failed')),
  -- 管线阶段（写人可读的进度说明，聊天与阅读页直接展示）
  stage             TEXT NOT NULL DEFAULT '',
  direction         TEXT NOT NULL DEFAULT '',
  synopsis          TEXT NOT NULL DEFAULT '',
  cover_key         TEXT NOT NULL DEFAULT '',
  session_id        TEXT NOT NULL DEFAULT '',
  error             TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS short_story_owner_idx ON short_story(owner_user_id, updated_at DESC);
