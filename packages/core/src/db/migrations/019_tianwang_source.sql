-- 母本登记：从 .skoob/tianwang/sources/<id>/source.json 迁来。
--
-- 老形状是「每个母本一个目录，目录里放 source.json + 三份正文」，列表靠
-- 扫目录。问题不在慢，在于**这是第二个真相源**：登记在磁盘、内容在磁盘，
-- 而平台要的是「存在哪、查从哪」是同一处。而且实测发现三份正文里
-- （original / canonical / analysis-book/chapters）只有章节进过对象存储，
-- 原文一个字节都没有——换台机器母本就没了，且无人察觉。
--
-- 现在：登记是业务事实 → PG；正文是大内容 → 对象存储。磁盘上不留。
CREATE TABLE IF NOT EXISTS tianwang_source (
  source_id            text PRIMARY KEY,
  title                text NOT NULL,
  author               text NOT NULL,
  -- undeconstructed | deconstructed
  state                text NOT NULL DEFAULT 'undeconstructed',
  source_encoding      text NOT NULL,
  normalized_encoding  text NOT NULL DEFAULT 'utf-8',
  -- 上传原件与归一正文的摘要。溯源链靠它们锚定：evidenceRef 指向的
  -- 到底还是不是当初那一版，比对这两个哈希。
  original_sha256      text NOT NULL,
  canonical_sha256     text NOT NULL,
  -- 上传时的原文件名。对象键要用它，不能丢。
  original_file_name   text NOT NULL,
  chapter_count        integer NOT NULL DEFAULT 0,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tianwang_source_state_check
    CHECK (state IN ('undeconstructed', 'deconstructed')),
  -- sourceId 会被拼进对象键，脏值等于让人写到别的前缀去。
  CONSTRAINT tianwang_source_id_shape
    CHECK (source_id ~ '^[a-z0-9][a-z0-9._-]{0,127}$')
);

-- 列表页按创建时间倒序。
CREATE INDEX IF NOT EXISTS tianwang_source_created_idx
  ON tianwang_source (created_at DESC, source_id);
