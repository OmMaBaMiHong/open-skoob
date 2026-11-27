-- 技能安装计数（2026-09-09，用户裁决：技能市场展示「被多少人下载」）。
-- 计数口径：累计安装人数（按用户去重，卸载不减）。
-- asset_usage.context 原白名单只有创作/拆书/API 三类，放行 'install'：
-- 安装时每人每资产记一行（recordInstallOnce 去重），卸载只删订阅行、
-- 不删这行事件，计数只增不减。
ALTER TABLE asset_usage DROP CONSTRAINT asset_usage_context_check;
ALTER TABLE asset_usage ADD CONSTRAINT asset_usage_context_check
  CHECK (context = ANY (ARRAY['create_book'::text, 'deconstruct_ref'::text, 'api_call'::text, 'install'::text]));
