-- 母本上传：断点续传的登记表。
--
-- 从 .skoob/tianwang/source-library.sqlite 迁来。原来的形状是
-- 「SQLite 记哪些分片到了 + 分片文件躺在本机磁盘」——这两半必须在一起，
-- 只搬索引会出现「库里说第 7 片到了，而这台机器的磁盘上没有」。
--
-- 所以是一起搬：**分片进对象存储**（S3/MinIO 的原生多段上传），
-- 登记进这里。断点续传因此变成真的 —— 换一台机器接着传也认。
CREATE TABLE IF NOT EXISTS tianwang_upload (
  id              TEXT PRIMARY KEY,
  -- 一个母本只能有一次在途上传（原来的 UNIQUE INDEX 同义）
  source_id       TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  author          TEXT NOT NULL,
  file_name       TEXT NOT NULL,
  byte_length     BIGINT NOT NULL CHECK (byte_length > 0),
  part_size       BIGINT NOT NULL CHECK (part_size > 0),
  status          TEXT NOT NULL CHECK (status IN ('uploading', 'completed')),
  -- 对象存储侧的多段上传 id 与最终对象键
  s3_upload_id    TEXT NOT NULL,
  object_key      TEXT NOT NULL,
  original_sha256 TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tianwang_upload_part (
  upload_id    TEXT NOT NULL REFERENCES tianwang_upload(id) ON DELETE CASCADE,
  part_number  INTEGER NOT NULL CHECK (part_number >= 0),
  start_offset BIGINT NOT NULL CHECK (start_offset >= 0),
  end_offset   BIGINT NOT NULL CHECK (end_offset > start_offset),
  sha256       TEXT NOT NULL,
  -- 对象存储回的分片 ETag，收尾时要按序回传
  etag         TEXT NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);
