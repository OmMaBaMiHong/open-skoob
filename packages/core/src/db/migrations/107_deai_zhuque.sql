-- 朱雀检测（腾讯 EdgeOne 网关 zhuque-text/classify）的平台配置 + 检测记录的引擎标记。
--
-- ── 密钥为什么加在 deai_scorer ──
--
-- 与 089（文风检查密钥）同一逻辑：朱雀是「天工检测这套服务怎么配」的另一路上游，
-- 平台级单例、同一个管理页维护。密封（secret-box / AES-256-GCM）后落库，
-- 管理端读写，出接口只说有没有、不回明文。网关地址一并入库：
-- 网关换代（换域名/换供应商路径）时运营在后台改，不用发镜像。
--
-- ── 引擎标记 ──
--
-- 朱雀结果独立呈现，不掺进天工融合分（2026-09-22 研究结论：第三方分数
-- 与自研分数是两个刻度）。检测记录因此要分得清当时跑的是哪个引擎——
-- 存量记录全是天工，DEFAULT 'tian' 不需要回填。
ALTER TABLE deai_scorer ADD COLUMN IF NOT EXISTS zhuque_gateway_url TEXT NOT NULL DEFAULT '';
ALTER TABLE deai_scorer ADD COLUMN IF NOT EXISTS zhuque_api_key_sealed BYTEA;
ALTER TABLE deai_detection ADD COLUMN IF NOT EXISTS engine TEXT NOT NULL DEFAULT 'tian';
