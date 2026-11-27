-- 模板封面的永久地址。
--
-- cover_key 是对象存储的键（事实源）；cover_url 是给前端直接展示用的冗余字段。
-- 存**站内路径**（/api/v1/covers/file/asset/<id>），不存域名——域名由前端按
-- 部署环境拼接，换域名/CDN 不用刷表。
-- 只服务 asset 表里的公开模板（天王模板/流派/智能体原型）；用户私有书封
-- 不落永久地址，照旧走按人签名的临时地址。
ALTER TABLE asset ADD COLUMN IF NOT EXISTS cover_url TEXT;

UPDATE asset
   SET cover_url = '/api/v1/covers/file/asset/' || id
 WHERE type IN ('book', 'genre', 'agent')
   AND coalesce(cover_key, '') <> ''
   AND cover_url IS NULL;
