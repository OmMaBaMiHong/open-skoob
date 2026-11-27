-- 暂停属于对应执行的终态，后续续跑不能抹去旧 General 的等待依据。
ALTER TABLE deconstruction_cost_run ADD COLUMN IF NOT EXISTS paused boolean;

-- 只回填仍有对应暂停事实的最新部分执行；历史未知记录继续保持 NULL。
UPDATE deconstruction_cost_run r SET paused=true
FROM book_catalog b
WHERE b.slug=r.slug AND r.status='partial' AND r.paused IS NULL
  AND b.paused_at >= r.started_at
  AND r.id=(SELECT id FROM deconstruction_cost_run WHERE slug=r.slug
    ORDER BY started_at DESC,id DESC LIMIT 1);
