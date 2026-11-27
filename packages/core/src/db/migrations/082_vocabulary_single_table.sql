-- 受控词表合成一张表。
--
-- 080 建了 deconstruction_relation_type 与 deconstruction_entity_type 两张表，
-- 列**一模一样**（name/zh/description/lexicon/sort_order/enabled/builtin），
-- 差别只是里面装的是哪一类。同一种东西拆两张表，代价是每加一个字段要改两处、
-- 每个读写路径要写两遍、约束要维护两份——081 加 attributes 时就只加在了实体那张上。
--
-- 现在一张表 + kind 鉴别列。
--
-- 名字形状按 kind 分别校验，这是**安全边界**不是洁癖：
-- 关系类型要拼进 Cypher 的边标签（`MERGE (a)-[r:`名字`]->(b)`，Cypher 不支持
-- 参数化边标签），所以必须约束成大写字母数字下划线；实体类型只作属性值用，
-- 允许首字母大写的驼峰。

CREATE TABLE IF NOT EXISTS deconstruction_vocabulary (
  kind        text NOT NULL CHECK (kind IN ('entity', 'relation')),
  name        text NOT NULL,
  zh          text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  -- 归一词表：命中其中任一写法即归到本类型（子串、不分大小写）。
  lexicon     text[] NOT NULL DEFAULT '{}',
  -- 抽取时的字段提示，喂给 NER 与本体生成的提示词。只有实体类型用得上。
  attributes  text[] NOT NULL DEFAULT '{}',
  -- 命中位置相同才按 sort_order 决胜，保证归一结果可复现。
  sort_order  integer NOT NULL DEFAULT 1000,
  enabled     boolean NOT NULL DEFAULT true,
  -- 内置项可停用、可改词表，但不该被删——图里已有的边还指着它。
  builtin     boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, name),
  CONSTRAINT deconstruction_vocabulary_name_shape CHECK (
    CASE kind
      WHEN 'relation' THEN name ~ '^[A-Z][A-Z0-9_]{0,63}$'
      WHEN 'entity'   THEN name ~ '^[A-Z][A-Za-z0-9]{0,63}$'
    END
  )
);

CREATE INDEX IF NOT EXISTS deconstruction_vocabulary_order
  ON deconstruction_vocabulary (kind, enabled, sort_order, name);

-- 搬存量（两张旧表可能因为迁移顺序不存在，用 DO 块兜住）。
DO $$
BEGIN
  IF to_regclass('deconstruction_relation_type') IS NOT NULL THEN
    INSERT INTO deconstruction_vocabulary
      (kind, name, zh, description, lexicon, sort_order, enabled, builtin, created_at, updated_at)
    SELECT 'relation', name, zh, description, lexicon, sort_order, enabled, builtin, created_at, updated_at
      FROM deconstruction_relation_type
    ON CONFLICT (kind, name) DO NOTHING;
    DROP TABLE deconstruction_relation_type;
  END IF;

  IF to_regclass('deconstruction_entity_type') IS NOT NULL THEN
    INSERT INTO deconstruction_vocabulary
      (kind, name, zh, description, lexicon, attributes, sort_order, enabled, builtin, created_at, updated_at)
    SELECT 'entity', name, zh, description, lexicon, attributes, sort_order, enabled, builtin, created_at, updated_at
      FROM deconstruction_entity_type
    ON CONFLICT (kind, name) DO NOTHING;
    DROP TABLE deconstruction_entity_type;
  END IF;
END $$;
