-- 天工 AI 检测的打分模型配置：从 .skoob/deai-scorer.json 搬进库。
--
-- ── 原来是什么样 ──
--
-- 一个 4KB 的 JSON 躺在项目根的 .skoob/ 下，配置页写它、检测流程读它。
-- 单机工具时代够用；做成平台之后三个问题：
--   · 多实例部署各读各的文件，配置页改完只有那一台生效；
--   · apiKey 明文躺在磁盘上（user_credential 里的密钥早就是密封的了）；
--   · 标定曲线在 calibration/*.json，跟配置分处两地，换模型忘了换标定
--     不会报错——只会给出一个刻度错了的 AIGC 值，比不给数还糟。
--
-- ── 为什么是单例表而不是 key/value ──
--
-- 「打分模型是哪个」对所有用户是同一个答案，跟 llm_provider 一样属于平台级
-- 配置，不按人。用 id=1 的单例表而不是通用 KV：字段有类型、有约束，
-- 加一列比在 JSON 里多塞一个键更难写错。
--
-- ── 空表 = 未配置 ──
--
-- 读不到就是「没配打分模型」，检测降级成只出表层特征，不给 AI 概率。
-- 宁可不给数，也不给一个瞎编的。
CREATE TABLE IF NOT EXISTS deai_scorer (
  -- 单例：CHECK 把行数钉死在 1，省掉「哪一行才算数」这个问题。
  id          SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  base_url    TEXT NOT NULL,
  model       TEXT NOT NULL,
  -- 密封后的 apiKey（secret-box，AES-256-GCM）。没有 key 就存空串。
  api_key_sealed BYTEA,
  top_logprobs   INT,
  -- 标定曲线本体。原来是 calibration_file 指向磁盘上的 json——
  -- 换台机器那个文件就不在了，而缺标定是**静默**降级，没人会发现。
  calibration    JSONB,
  -- 标定的出处，只作展示（哪次 calibrate:ppl 跑出来的）。
  calibration_label TEXT NOT NULL DEFAULT '',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
