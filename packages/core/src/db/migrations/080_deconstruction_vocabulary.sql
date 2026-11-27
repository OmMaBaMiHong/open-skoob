-- 拆书受控词表落库：代码常量降级为种子，启动幂等同步，运行时只认库。
--
-- 为什么必须落库：关系类型是平台会持续新增的资产（拆宫斗要「份位」、拆仙侠要
-- 「道侣」、拆都市要「带教」），锁在 TS 常量里等于加一类发一次版。
--
-- name 的 CHECK 是安全边界，不是洁癖：关系类型要拼进 Cypher 的边标签
-- （`MERGE (a)-[r:\`${type}\`]->(b)`，Cypher 的边标签不支持参数化），
-- 所以能进这张表的名字必须先被约束成「大写字母数字下划线」。

CREATE TABLE IF NOT EXISTS deconstruction_relation_type (
  name text PRIMARY KEY CHECK (name ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  zh text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  -- 归一词表：命中其中任一写法即归到本类型（子串、不分大小写）。
  lexicon text[] NOT NULL DEFAULT '{}',
  -- 同一段文字命中多类时，命中位置相同才按 sort_order 决胜，保证结果可复现。
  sort_order integer NOT NULL DEFAULT 1000,
  enabled boolean NOT NULL DEFAULT true,
  -- 内置项可停用、可改词表，但不该被删掉——图里已有的边还指着它。
  builtin boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deconstruction_relation_type_order
  ON deconstruction_relation_type (enabled, sort_order, name);

CREATE TABLE IF NOT EXISTS deconstruction_entity_type (
  name text PRIMARY KEY CHECK (name ~ '^[A-Z][A-Za-z0-9]{0,63}$'),
  zh text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  lexicon text[] NOT NULL DEFAULT '{}',
  sort_order integer NOT NULL DEFAULT 1000,
  enabled boolean NOT NULL DEFAULT true,
  builtin boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deconstruction_entity_type_order
  ON deconstruction_entity_type (enabled, sort_order, name);
