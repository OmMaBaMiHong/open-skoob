-- 创作模型跟随用户全局默认；书籍不再保存独立服务/模型绑定。
-- 工作流、章节、正文以及历史执行记录均保留。
UPDATE book
SET config = jsonb_set(config, '{creationLoop}', (config->'creationLoop') - 'service' - 'model'),
    updated_at = now()
WHERE jsonb_typeof(config->'creationLoop') = 'object'
  AND ((config->'creationLoop') ? 'service' OR (config->'creationLoop') ? 'model');
