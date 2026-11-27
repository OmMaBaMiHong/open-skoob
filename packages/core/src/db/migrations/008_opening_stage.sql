-- 新增「开卷」阶段（开卷师）
--
-- 开卷师只读黄金三章，定题材/风格/世界底子/金手指。它排在测绘师之后、
-- 本体师之前：要先有索引才读得到第一章，而它的产出（题材、风格）是后面
-- 每一关的上下文。
--
-- stage 的 CHECK 是白名单，不加这一条 advanceStage('opening') 会被直接拒。
ALTER TABLE book_catalog DROP CONSTRAINT IF EXISTS book_catalog_stage_check;
ALTER TABLE book_catalog ADD CONSTRAINT book_catalog_stage_check CHECK (
  stage IN ('pending','stored','indexed','opening','graph_ready','chaptering',
            'outlining','extracting','profiling','auditing','ready','failed')
);
