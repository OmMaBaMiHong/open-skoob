-- 受控设定库 —— 重建成一张表，拆书发现自动入库。
--
-- ## 这张表是什么
--
-- 小说领域的**受控设定库**：实体类型与关系类型，以及每一类下面「网文里会怎么写」
-- 的说法。作用是把模型的自由文本归一成稳定、可查询的图谱 schema
-- （关系类型直接成为 Neo4j 的边标签）。
--
-- ## 数据从哪来
--
--   1. `source='builtin'` —— 出厂种子，代码里的 masters-seed.ts，启动时幂等入库；
--   2. `source='discovered'` —— **拆书拆出来的新设定，自动入库**。
--
-- 第 2 条是这个库能长大的原因。拆书提示词本来就要求模型给新类别附上
-- displayLabels（`{dimension, code, zh, en}`，code 是稳定英文编码），
-- 所以建一个新类型需要的信息模型已经交给我们了，不需要人再去起名字。
-- 这本书拆完，它带来的新设定当场生效，下一本书就能归一到它。
--
-- ## 为什么推倒重建
--
-- 082/083 建的结构有两个问题，都是上一版设计得太绕：
--   - 主键用了 (kind, name) 复合键，跟仓里 id 主键的惯例不一致；
--   - 另起了一张 candidate 候选表做「人工分诊队列」，还带出现次数、跨书排序
--     这些规则——而拆书本来就该是自动的，那张表和那些规则都是多余的。
-- 状态流转保留在本表的 status 上，后台 CRUD 直接改这一列，口是留着的。

DROP TABLE IF EXISTS deconstruction_vocabulary_candidate;

CREATE TABLE IF NOT EXISTS deconstruction_vocabulary_v2 (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('entity', 'relation')),
  name        text NOT NULL,
  zh          text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  -- 归一词表：命中其中任一写法即归到本类型（子串、不分大小写）。
  -- 拆书发现新说法时，往这里追加。
  lexicon     text[] NOT NULL DEFAULT '{}',
  -- 抽取字段提示，喂给 NER 与本体生成的提示词。实体类型用。
  attributes  text[] NOT NULL DEFAULT '{}',
  -- 出厂种子还是拆书发现的。发现的那些改起来没有顾虑，种子不该被随意删。
  source      text NOT NULL DEFAULT 'builtin' CHECK (source IN ('builtin', 'discovered')),
  -- 状态流转：停用的不参与归一、不进提示词，但图里已有的边仍指着它。
  -- 后台 CRUD 改的就是这一列。
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  -- 哪本书带进来的（source='discovered' 时有值），排查「这个类型哪来的」用。
  discovered_from text,
  -- 命中位置相同才按 sort_order 决胜，保证归一结果可复现。
  sort_order  integer NOT NULL DEFAULT 1000,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, name),
  -- 名字形状按 kind 分别校验。这是**安全边界**：关系类型要拼进 Cypher 的
  -- 边标签（`MERGE (a)-[r:名字]->(b)`，Cypher 不支持参数化边标签），
  -- 而现在这张表会被拆书自动写入，校验不能省。
  CONSTRAINT deconstruction_vocabulary_name_shape CHECK (
    CASE kind
      WHEN 'relation' THEN name ~ '^[A-Z][A-Z0-9_]{0,63}$'
      WHEN 'entity'   THEN name ~ '^[A-Z][A-Za-z0-9]{0,63}$'
    END
  )
);

DO $$
BEGIN
  IF to_regclass('deconstruction_vocabulary') IS NOT NULL THEN
    INSERT INTO deconstruction_vocabulary_v2
      (kind, name, zh, description, lexicon, attributes, source, status, sort_order, created_at, updated_at)
    SELECT kind, name, zh, description, lexicon, attributes,
           CASE WHEN builtin THEN 'builtin' ELSE 'discovered' END,
           CASE WHEN enabled THEN 'active' ELSE 'disabled' END,
           sort_order, created_at, updated_at
      FROM deconstruction_vocabulary
    ON CONFLICT (kind, name) DO NOTHING;
    DROP TABLE deconstruction_vocabulary;
  END IF;
END $$;

ALTER TABLE deconstruction_vocabulary_v2 RENAME TO deconstruction_vocabulary;

CREATE INDEX IF NOT EXISTS deconstruction_vocabulary_lookup
  ON deconstruction_vocabulary (kind, status, sort_order, name);
