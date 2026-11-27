-- 专家团的底层分型（2026-09-02）
--
-- 「作品专家团」（一本书创作/拆书沉淀出的，如《都市怪谈》专家团）和
-- 「平台工具团」（六师创作团、拆书专家团——流水线角色，不是书的资产）
-- 此前在数据层没有区分，前端只能靠名字猜。现在：
--   type='book'                → 作品专家团的载体（每本书一支，已有）
--   type='team' + team_kind    → 平台工具团（本迁移新增；'builtin' 内置，
--                                以后用户自建团用 'custom'）
-- 智能体本身仍是 type='agent'。三类在资产层各有其名。

ALTER TABLE asset DROP CONSTRAINT IF EXISTS asset_type_check;
ALTER TABLE asset ADD CONSTRAINT asset_type_check
  CHECK (type IN ('book','genre','agent','setting','team'));

ALTER TABLE asset
  ADD COLUMN IF NOT EXISTS team_kind TEXT NOT NULL DEFAULT '';
ALTER TABLE asset DROP CONSTRAINT IF EXISTS asset_team_kind_check;
ALTER TABLE asset ADD CONSTRAINT asset_team_kind_check
  CHECK (team_kind IN ('','builtin','custom'));
