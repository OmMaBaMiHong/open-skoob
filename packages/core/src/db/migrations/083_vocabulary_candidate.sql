-- 拆书发现的新说法 —— 受控词表的**进货渠道**。
--
-- 没有这张表之前，词表只能靠人手动加：模型吐出「共享梦境」这种表里没有的说法，
-- 归一认不出，落 DISCOVERED_RELATION、原词存在边属性上，然后就没了。
-- 拆一百本书，词表一个字都不会长——而我们要做的是小说领域的知识库，
-- 词表本来就该随着拆的书越来越多、越来越全。
--
-- 为什么不直接写进 deconstruction_vocabulary：
--   1. 那是**受控**词表。模型一次幻觉就能塞进一个类型，而关系类型要拼进
--      Cypher 的边标签，图谱 schema 会被污染。
--   2. 这里存的不是「类型」，是「观察」——某本书某一章里模型用了这个词、用了几次、
--      证据长什么样。它最终要么变成某个已有类型的一条同义词，要么升格成新类型，
--      要么被否掉。列和生命周期都和受控词表不是一回事。
CREATE TABLE IF NOT EXISTS deconstruction_vocabulary_candidate (
  kind          text NOT NULL CHECK (kind IN ('entity', 'relation')),
  -- 模型的原话，原样保留（「共享梦境」「立血契」）。不做大小写归一：
  -- 分诊的人要看见模型到底怎么写的。
  raw           text NOT NULL CHECK (btrim(raw) <> ''),
  -- 见过几次、在哪些书里见过 —— 分诊优先级就看这个：
  -- 跨三本书出现二十次的说法，比只在一本书里出现一次的更值得收。
  occurrences   integer NOT NULL DEFAULT 1 CHECK (occurrences >= 0),
  books         text[] NOT NULL DEFAULT '{}',
  -- 一条证据，让分诊的人不用回原文就能判断。
  sample        text NOT NULL DEFAULT '',
  status        text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'accepted', 'rejected')),
  -- 采纳后归到哪个受控类型（作为它的一条同义词，或新建的那个类型本身）。
  resolved_to   text,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, raw)
);

-- 分诊列表按「出现最多的待处理项」排。
CREATE INDEX IF NOT EXISTS deconstruction_vocabulary_candidate_triage
  ON deconstruction_vocabulary_candidate (kind, status, occurrences DESC, raw);
