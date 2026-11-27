-- 模型提供商与模型路由用途：从硬编码搬进库。
--
-- ── 原来是什么样 ──
--
--   · 服务商预设（baseUrl / 温度区间 / 模型能力卡）写死在
--     `llm/service-presets.ts`、`llm/providers/legacy-cards.ts`；
--   · 生图服务写死在 `llm/cover-providers.ts`；
--   · 「哪些用途可以单独指定模型」写死在**前端** types/creation-loop.ts。
--
-- 于是上游加一家服务商、改一个 baseUrl、某个模型上下文窗口从 12.8 万提到
-- 100 万——都要改代码、重新发版。legacy-cards.ts 的文件头就记着这类事故：
-- deepseek-v4-flash 真实窗口 100 万却被按 12.8 万拦下，拆一本 1440 章的书
-- 直接卡死几小时，而那个限制根本不存在。
--
-- ── 这两张表是平台级的，不按用户 ──
--
-- 「gaotk 的 baseUrl 是什么」「执笔师这个用途存不存在」对所有人是同一个答案。
-- 用户自己加的端点仍在 user_model_config.services（那才是按人的）。
--
-- ── 空表 = 用代码里的内置值 ──
--
-- 读取一律「库里有就用库里的，没有回落内置常量」。这样：
--   · 全新部署不跑种子脚本也能用；
--   · 改错了删掉那一行就回到已知可用的状态，不用回滚发版。

-- ① 服务商。
CREATE TABLE IF NOT EXISTS llm_provider (
  -- 与 user_credential.service_key、user_model_config.service_key 同一口径。
  service_key    TEXT PRIMARY KEY,
  label          TEXT NOT NULL,
  base_url       TEXT NOT NULL DEFAULT '',
  -- openai | anthropic —— 决定请求体与鉴权头的形状。
  provider_family TEXT NOT NULL DEFAULT 'openai'
                    CHECK (provider_family IN ('openai','anthropic')),
  -- openai-completions | openai-responses | anthropic-messages | …
  api            TEXT NOT NULL DEFAULT 'openai-completions',
  -- 温度：[下限, 上限]，以及默认值与写作档。各家约束不同（Anthropic 上限 1，
  -- Moonshot 的 kimi-k2.X 强制 1），写死在代码里就没法跟着上游调。
  temperature_min   REAL,
  temperature_max   REAL,
  temperature_default REAL,
  temperature_writing REAL,
  temperature_hint  TEXT NOT NULL DEFAULT '',
  -- 探模型清单用的地址（有的家和 base_url 不同）。空则用 base_url。
  models_base_url TEXT NOT NULL DEFAULT '',
  -- 模型能力卡：[{id, contextWindowTokens, maxOutput}]。
  -- 用 jsonb 而不是拆一张 llm_model 表：它整份读整份写，从不按模型查询，
  -- 拆表只会多一次 join 和一套同步逻辑。
  models         JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- 这家的模型清单是动态的（聚合站/本地），别拿静态清单去拦用户填的模型。
  dynamic_models BOOLEAN NOT NULL DEFAULT false,
  -- 生图能力：非空表示这家能出图，值是可用的生图模型 id 列表。
  image_models   JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- 下线的服务商留行不删——存量用户配着它，删了他们的配置会指向空。
  enabled        BOOLEAN NOT NULL DEFAULT true,
  sort_order     INTEGER NOT NULL DEFAULT 100,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS llm_provider_enabled_idx
  ON llm_provider (sort_order) WHERE enabled;

-- ② 可以单独指定模型的用途。
--
-- 这份清单原来在**前端**写死。后果不只是改起来要发版：id 必须与后端
-- `agentCtxFor("<name>")` 的调用逐字一致，写错了不报错、只是那条路由永远
-- 不生效——而前端根本无从校验。放进库之后两边读同一份。
CREATE TABLE IF NOT EXISTS llm_route_purpose (
  -- 与 agentCtxFor("<id>") 一致，或 'image' / 'deai-scorer' 这类非 agent 用途。
  id           TEXT PRIMARY KEY,
  label        TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  -- 建议用强模型（吃结构化输出/长上下文，弱模型容易写不全）。
  needs_strong BOOLEAN NOT NULL DEFAULT false,
  enabled      BOOLEAN NOT NULL DEFAULT true,
  sort_order   INTEGER NOT NULL DEFAULT 100,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS llm_route_purpose_enabled_idx
  ON llm_route_purpose (sort_order) WHERE enabled;
