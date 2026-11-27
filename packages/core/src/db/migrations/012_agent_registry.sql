-- 智能体名册（Phase 1）
--
-- 为什么要建这张表：同一个智能体此前散在四个地方 ——
--   .skoob/character-cards.db                 全局库（SQLite）
--   books/<id>/story/tianyan/agent_cards.json 每本书一份（仿真跑轮次时直接读它）
--   Neo4j 图谱 Entity 节点                     画像又写了一份
--   .skoob/user-agent.json                    用户自己的智能体
-- 前端要做大量 join、剧场只能按名字硬对画像，根源就在这。这里收敛成一个真相源。
--
-- 为什么不放图谱：
--   图谱擅长「谁和谁什么关系」，不擅长「这个账号有哪些智能体、按权重排、分页、
--   哪些书用过它」。后者是名册型查询，要索引与 join。**关系仍留 Neo4j**，
--   本表只用 graph_id 做逻辑关联。

CREATE TABLE IF NOT EXISTS agent (
  id             BIGSERIAL PRIMARY KEY,
  -- 稳定业务 id。由 (origin, name) 确定性派生，见 agent-store.ts 的 agentUid()——
  -- 导入脚本因此天然幂等，重跑不会造出两份。
  uid            TEXT NOT NULL UNIQUE,
  -- sub2api 的用户 id。跨库不建外键，只作逻辑关联（与 asset 表同一处理）。
  -- NULL = 公共卡（天魔采集来的那批）。
  owner_user_id  TEXT,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL DEFAULT 'character'
                 CHECK (kind IN ('character','organization','faction','artifact','ability','creature','concept')),
  -- 后端 AGENT_TYPE_DEFS 的 typeId（protagonist / antagonist / faction_leader /
  -- ally_mentor / media / specialist / supporting / background）。
  -- 不加 CHECK：分类表在代码里演进，DDL 跟着改会让加一个分类变成一次迁移。
  agent_type     TEXT NOT NULL DEFAULT '',
  tier           TEXT NOT NULL DEFAULT '',        -- major | minor（层级，不是分类）
  plot_weight    INTEGER NOT NULL DEFAULT 50 CHECK (plot_weight BETWEEN 0 AND 100),

  -- 天衍画像的十四字段（缺失是常态：画像是逐步生成的，空串而非 NULL，读侧不用判两次）
  persona        TEXT NOT NULL DEFAULT '',
  bio            TEXT NOT NULL DEFAULT '',
  appearance     TEXT NOT NULL DEFAULT '',
  goal           TEXT NOT NULL DEFAULT '',
  conflict       TEXT NOT NULL DEFAULT '',
  abilities      TEXT NOT NULL DEFAULT '',
  relationships  TEXT NOT NULL DEFAULT '',
  growth         TEXT NOT NULL DEFAULT '',
  behavior       TEXT NOT NULL DEFAULT '',
  flow_tags      TEXT[] NOT NULL DEFAULT '{}',

  -- tianmo（公共采集）| book:<书id> | user（账号化身）| import
  origin         TEXT NOT NULL,
  -- 魔改派生链：原卡保留，改写出的新卡是新增，parent_id 指回来源
  parent_id      BIGINT REFERENCES agent(id) ON DELETE SET NULL,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft','active','archived')),
  -- 关联的 Neo4j 图（关系去那边查）
  graph_id       TEXT,
  -- 这张卡是从哪个模板改写来的（沿用 agent_cards.json 的 fromTemplate 语义）
  from_template  TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- 同名角色在**不同**书里是常态（「老周」哪本书都有），所以不做全局名字唯一；
  -- 但同一来源内名字必须唯一 —— agent_cards.json 本来就是按名字去重的，
  -- 这条约束把那个隐含规则变成数据库保证，也让 upsert 有确定的冲突键。
  UNIQUE (origin, name)
);

CREATE INDEX IF NOT EXISTS agent_owner_idx  ON agent(owner_user_id, status);
CREATE INDEX IF NOT EXISTS agent_origin_idx ON agent(origin);
CREATE INDEX IF NOT EXISTS agent_name_idx   ON agent(name);
CREATE INDEX IF NOT EXISTS agent_graph_idx  ON agent(graph_id);

-- 智能体 × 书。
--
-- 「用户的智能体可以参与任何一本书的创作」这件事，落到数据上就是往这里加一行；
-- 天衍生成的本书角色也在这里挂 role='cast'。剧场取在场角色 = 查这张表，
-- 不再去读 agent_cards.json。
CREATE TABLE IF NOT EXISTS agent_book (
  agent_id        BIGINT NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  book_id         TEXT   NOT NULL,
  role            TEXT   NOT NULL DEFAULT 'cast'
                  CHECK (role IN ('cast','user-agent','template')),
  -- 同一个智能体在不同书里的戏份可以不同（复用时不必改原卡）
  weight_override INTEGER CHECK (weight_override BETWEEN 0 AND 100),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, book_id)
);

CREATE INDEX IF NOT EXISTS agent_book_book_idx ON agent_book(book_id, role);
