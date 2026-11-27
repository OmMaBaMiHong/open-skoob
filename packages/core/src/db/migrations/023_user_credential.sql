-- 用户的模型凭证与模型选择：两样都是**每个人自己的**，不是这台机器的。
--
-- 现状是 .skoob/secrets.json 一个明文文件放着全部 API key，skoob.json 里
-- 放着全局的 llm.services / defaultModel / modelOverrides。单机自用没问题；
-- 做平台就是两个洞：
--   1. A 用户配的 key，B 用户登录后照样能拿去烧——那是**别人的钱**；
--   2. A 改一次默认模型，B 正在跑的创作跟着换模型。
--
-- ── 两条腿都要 ──
--
-- BYOK：用户把自己在任何一家（或我们中转站）申请的 key 填进来，source='byok'。
--   key 是他的，我们只是代为保管和调用；他随时可以删。
--
-- 平台代开：开了套餐会员，我们在中转站替他建一个 key，source='platform'，
--   upstream_id 记住中转站那侧的 id——退订/到期要能吊销，不能只在本地删掉
--   一行了事（本地删了，中转站那个 key 还活着，等于漏了一把钥匙）。
--   这个 key 也能拿去外部用，那是有意的：它就是他的 key。
--
-- ── 密文 ──
--
-- api_key 落库必须是密文（AES-256-GCM，密钥来自 SKOOB_SECRET_KEY）。
-- 明文只在**用它发请求的那一刻**存在于内存。列表接口永远只回 last4，
-- 没有任何接口回明文——用户自己也拿不回来，只能删了重建。这不是不方便，
-- 是不给「导出所有 key」这种事留下入口。
CREATE TABLE IF NOT EXISTS user_credential (
  id                bigserial PRIMARY KEY,
  -- app_user.id。跨库不建外键（与 agent/asset 同一处理），只作逻辑关联。
  user_id           text NOT NULL,
  -- 服务商 key，与 llm.services 的 key 同一套：deepseek / gaotk / custom:Env LLM
  service_key       text NOT NULL,
  label             text NOT NULL DEFAULT '',
  -- custom:* 服务商必须自带 baseUrl；预置服务商留空走 preset。
  base_url          text NOT NULL DEFAULT '',
  -- AES-256-GCM 密文（含 iv 与 tag，见 secret-box.ts 的封装格式）。
  api_key_cipher    bytea NOT NULL,
  -- 展示用后四位。凑不满四位的短 key 就存实际长度，不补齐、不回明文。
  api_key_last4     text NOT NULL DEFAULT '',
  -- 'byok'（用户自带）| 'platform'（会员权益，我们在中转站代开）
  source            text NOT NULL DEFAULT 'byok',
  -- 中转站那侧的 key id。平台代开时必填，用于到期/退订时**上游吊销**。
  upstream_id       text,
  -- 'active' | 'revoked'。吊销保留行，不物理删——要能回答「这把钥匙什么时候没的」。
  status            text NOT NULL DEFAULT 'active',
  expires_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  last_used_at      timestamptz
);

-- 一个人在一家服务商下只能有一把**在用**的 key。
-- 部分索引而非普通唯一约束：吊销过的行要留着，不能挡住重新配置。
CREATE UNIQUE INDEX IF NOT EXISTS user_credential_active_uniq
  ON user_credential (user_id, service_key) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS user_credential_user_idx ON user_credential (user_id);

-- 用户的模型选择。一人一行；没有行 = 用平台默认。
CREATE TABLE IF NOT EXISTS user_model_config (
  user_id           text PRIMARY KEY,
  -- 默认服务商（user_credential.service_key）。
  service_key       text,
  default_model     text,
  -- 批量/低成本档（章节正文这类高频调用走它）。
  bulk_model        text,
  -- 按用途覆盖：{"deai-scorer": "...", "image": "..."}。
  -- 用 jsonb 而不是拆列：用途会随功能增加，不该每加一个就改表。
  overrides         jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- 用户自定义的服务端点（baseUrl / apiFormat / temperature…）。
  -- 平台预置的那几家不进这里，只有用户自己加的 custom:* 才进。
  services          jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
