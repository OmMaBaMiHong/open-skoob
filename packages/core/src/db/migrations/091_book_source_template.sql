-- 二创书 → 母本模板：把这条关系落成库里的事实。
--
-- ── 为什么必须有这张表 ──
--
-- 在此之前，「这本二创书的母本是哪个模板」只活在两个不可靠的地方：
--
--   ① 意图卡里的 templateIds —— 那是**模型填的**。模型看见指令里写着
--      「母本：《苟在初圣魔门当人材》」，就按书名编了个
--      `novel-source-苟在初圣魔门当人材`。真实 id 是
--      `novel-source-<slug>-<rev12>`，含内容修订号，**书名猜不出来**。
--   ② 工作流 plan 里的副本 —— plan 是不可变事件（workflow.created）。
--      坏 id 一旦烧进去，每次重试都从同一份 plan 重新取，
--      于是「重新生成」「换模型重试」点多少次都是同一个错。
--
-- 真实事故：书《我在魔门当人材》（2026-09-20 建）卡在第 2 步世界观生成，
-- 报「所选模板不存在或无权访问」。母本其实**拆完了、模板也在库里**，
-- 只是 plan 里存的是书名不是 slug。用户点了两次重试，两次都失败。
--
-- ── 一本书可以有多个母本 ──
--
-- 二创不一定只参考一本书：mixed-policy（融合）本来就是多母本，
-- remold/sequel 也可能同时挂几个模板。所以**一本书多行**。
-- 多母本必须有确定的先后，否则「以哪本为主」全看数据库返回顺序：
--   position  用户选择时的次序，0 = 主母本。世界观/人设冲突时按它定优先级。
--             不能按 id 或 slug 排——母本 slug 里带的是内容哈希，序是随机的。
--
-- ── 关联一律用数字 id，但**不建外键**（仓库规矩）──
--
-- 全库单表查询、不用外键、不用 JOIN。所以这里的三个 *_asset_id 都是普通
-- bigint 列，不是 REFERENCES。关联在应用层按 id 两次查询、内存拼装。
--
--   id                    代理主键 BIGSERIAL（主键必须是数字，不用 text）
--   book_asset_id         二创书本体（asset type='book'，slug=book.id）
--   template_asset_id     母本模板（asset type='skill'，novel-source-<slug>-<rev>）
--   source_book_asset_id  母本书本体，从模板的 novel-skill.json sourceBookId 解析而来；
--                         有了它就能直接查 book_catalog，不必再按书名去猜
--
-- 没有外键就没有级联，所以下面这三条**由应用层负责**，不是数据库替你兜：
--   · 删二创书    → 同时删掉它的关系行（`deleteBookSourceTemplates`）
--   · 删母本模板  → 先查还有没有书在用；有就不让删。
--                   这张表存在的全部意义就是「母本永远不丢」，
--                   悄悄删掉母本等于允许它丢回去
--   · 母本书下架  → 关系仍然成立，只是 source_book_asset_id 指向的书没了；
--                   读的时候查不到就是查不到，不做静默改写
CREATE TABLE IF NOT EXISTS book_source_template (
  id                   BIGSERIAL PRIMARY KEY,
  book_asset_id        BIGINT  NOT NULL,
  template_asset_id    BIGINT  NOT NULL,
  source_book_asset_id BIGINT,
  position             INTEGER NOT NULL DEFAULT 0,
  mode                 TEXT    NOT NULL DEFAULT '',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 同一本书不重复挂同一个母本
  UNIQUE (book_asset_id, template_asset_id),
  -- 次序在一本书内唯一：没有这条，两个母本都能是 0 号位，
  -- 「主母本是谁」又变回看运气
  UNIQUE (book_asset_id, position)
);

CREATE INDEX IF NOT EXISTS book_source_template_template_idx
  ON book_source_template (template_asset_id);
CREATE INDEX IF NOT EXISTS book_source_template_source_idx
  ON book_source_template (source_book_asset_id);

-- 回填：已有书的 book.config->'templateIds' 里那些能对上真实资产的，补成关系行。
-- 对不上的（就是上面说的按书名编出来的）**故意不回填**——写进去等于把坏数据
-- 洗白，那些书需要人工确认母本到底是哪一本。
--
-- 单表查询的规矩管的是应用代码；这里是一次性回填，用子查询取 id，不连表。
INSERT INTO book_source_template (book_asset_id, template_asset_id, position, mode)
SELECT src.book_asset_id, src.template_asset_id, src.position, src.mode
  FROM (
    SELECT
      (SELECT ba.id FROM asset ba WHERE ba.type = 'book' AND ba.slug = b.id LIMIT 1)
        AS book_asset_id,
      (SELECT ta.id FROM asset ta WHERE ta.type = 'skill' AND ta.slug = e.tid LIMIT 1)
        AS template_asset_id,
      (ROW_NUMBER() OVER (PARTITION BY b.id ORDER BY e.ord) - 1)::int AS position,
      COALESCE((
        SELECT m.value #>> '{}'
          FROM jsonb_array_elements((b.config::jsonb) -> 'templateIds') m
         WHERE m.value #>> '{}' IN ('sequel-policy','remold-policy','mixed-policy','fresh-policy')
         LIMIT 1
      ), '') AS mode
    FROM book b,
         LATERAL (
           SELECT t.value #>> '{}' AS tid, t.ordinality AS ord
             FROM jsonb_array_elements((b.config::jsonb) -> 'templateIds')
                  WITH ORDINALITY AS t(value, ordinality)
         ) e
   WHERE jsonb_typeof((b.config::jsonb) -> 'templateIds') = 'array'
     AND e.tid LIKE 'novel-source-%'
  ) src
 WHERE src.book_asset_id IS NOT NULL
   AND src.template_asset_id IS NOT NULL
ON CONFLICT DO NOTHING;
