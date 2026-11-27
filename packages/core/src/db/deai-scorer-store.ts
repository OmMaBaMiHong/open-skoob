/**
 * 天工 AI 检测的打分模型配置。
 *
 * 平台级单例（见迁移 035）：「打分模型是哪个」对所有用户是同一个答案。
 * apiKey 密封存放，标定曲线跟配置放在一起——原来配置在 `.skoob/deai-scorer.json`、
 * 标定在 `calibration/*.json`，换模型忘了换标定不会报错，只会给出一个刻度
 * 错了的 AIGC 值。
 */
import { query } from "./pool.js";
import { sealSecret, openSecret, hasSecretKey } from "./secret-box.js";

export interface DeaiScorerRow {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly topLogprobs?: number;
  readonly calibration: unknown | null;
  readonly calibrationLabel: string;
}

export interface SaveDeaiScorerInput {
  readonly baseUrl: string;
  readonly model: string;
  /** undefined = 不动；空串 = 清掉；有值 = 换成这个。 */
  readonly apiKey?: string;
  readonly topLogprobs?: number;
  readonly calibration?: unknown | null;
  readonly calibrationLabel?: string;
}

interface Row {
  base_url: string;
  model: string;
  api_key_sealed: Buffer | null;
  top_logprobs: number | null;
  calibration: unknown | null;
  calibration_label: string;
}

/** 读配置。没配过、库不可用、密文开不了——都返回 null，调用方按「没配」处理。 */
export async function readDeaiScorer(): Promise<DeaiScorerRow | null> {
  const rows = await query<Row>(
    `SELECT base_url, model, api_key_sealed, top_logprobs, calibration, calibration_label
       FROM deai_scorer WHERE id = 1`, [],
  );
  const row = rows[0];
  if (!row?.base_url || !row.model) return null;

  let apiKey: string | undefined;
  if (row.api_key_sealed && hasSecretKey()) {
    // 密钥换了、密文坏了 → 当作没配 apiKey，而不是让整条检测链路抛。
    try { apiKey = openSecret(row.api_key_sealed); } catch { apiKey = undefined; }
  }
  return {
    baseUrl: row.base_url,
    model: row.model,
    ...(apiKey ? { apiKey } : {}),
    ...(row.top_logprobs !== null ? { topLogprobs: row.top_logprobs } : {}),
    calibration: row.calibration ?? null,
    calibrationLabel: row.calibration_label,
  };
}

/**
 * 存配置。
 *
 * apiKey 三态：没传保留原值、传空串清掉、传了就换。用 COALESCE 做不到——
 * 「没传」和「清掉」在 SQL 里都是 NULL，合在一起就再也清不掉了
 * （user_model_config 上踩过这个坑）。所以先读回来自己决定。
 */
export async function saveDeaiScorer(input: SaveDeaiScorerInput): Promise<boolean> {
  const existing = await query<Row>(`SELECT api_key_sealed FROM deai_scorer WHERE id = 1`, []);
  const prevSealed = existing[0]?.api_key_sealed ?? null;
  const sealed = input.apiKey === undefined
    ? prevSealed
    : (input.apiKey && hasSecretKey() ? sealSecret(input.apiKey) : null);

  const rows = await query<{ id: number }>(
    `INSERT INTO deai_scorer (id, base_url, model, api_key_sealed, top_logprobs, calibration, calibration_label, updated_at)
     VALUES (1, $1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (id) DO UPDATE SET
       base_url = EXCLUDED.base_url,
       model = EXCLUDED.model,
       api_key_sealed = EXCLUDED.api_key_sealed,
       top_logprobs = EXCLUDED.top_logprobs,
       calibration = EXCLUDED.calibration,
       calibration_label = EXCLUDED.calibration_label,
       updated_at = now()
     RETURNING id`,
    [
      input.baseUrl, input.model, sealed,
      input.topLogprobs ?? null,
      input.calibration === undefined ? null : JSON.stringify(input.calibration),
      input.calibrationLabel ?? "",
    ],
  );
  return rows.length > 0;
}

/**
 * 天工文风检查（JEV）的平台密钥。
 *
 * 与打分模型同表不同事：读写都不碰 base_url/model，也不要求它们已配置——
 * 文风检查和困惑度打分是两个独立上游，没配打分模型不该让文风检查也读不到密钥
 * （readDeaiScorer 在 base_url 为空时返回 null，所以不能借道它取这个 key）。
 */
export async function readDeaiStyleApiKey(): Promise<string | undefined> {
  const rows = await query<{ style_api_key_sealed: Buffer | null }>(
    `SELECT style_api_key_sealed FROM deai_scorer WHERE id = 1`, [],
  );
  const sealed = rows[0]?.style_api_key_sealed;
  if (!sealed || !hasSecretKey()) return undefined;
  // 密钥换了、密文坏了 → 当作没配，而不是让整条检测链路抛。
  try { return openSecret(sealed); } catch { return undefined; }
}

export type SaveStyleApiKeyResult = "saved" | "cleared" | "no_secret_key";

/**
 * 朱雀检测（腾讯 EdgeOne 网关）的平台配置。
 *
 * 与文风检查密钥同一张表第三件事：朱雀和打分模型、JEV 是三个互相独立的上游，
 * 读写都不碰彼此的字段。gatewayUrl 空串 = 用客户端内置默认网关；
 * apiKey 密封存放，出接口只说有没有。
 */
export interface ZhuqueConfigRow {
  readonly gatewayUrl: string;
  readonly apiKey?: string;
}

export async function readDeaiZhuqueConfig(): Promise<ZhuqueConfigRow | null> {
  const rows = await query<{ gateway_url: string | null; api_key_sealed: Buffer | null }>(
    `SELECT zhuque_gateway_url AS gateway_url, zhuque_api_key_sealed AS api_key_sealed FROM deai_scorer WHERE id = 1`, [],
  );
  const row = rows[0];
  if (!row) return null;
  let apiKey: string | undefined;
  if (row.api_key_sealed && hasSecretKey()) {
    // 密钥换了、密文坏了 → 当作没配 apiKey，而不是让整条检测链路抛。
    try { apiKey = openSecret(row.api_key_sealed); } catch { apiKey = undefined; }
  }
  return { gatewayUrl: row.gateway_url ?? "", ...(apiKey ? { apiKey } : {}) };
}

/** 存配置。apiKey 三态同文风检查：没传保留、空串清掉、有值替换。gatewayUrl 传空串回到默认网关。 */
export async function saveDeaiZhuqueConfig(input: { gatewayUrl: string; apiKey?: string }): Promise<boolean> {
  const existing = await query<{ api_key_sealed: Buffer | null }>(
    `SELECT zhuque_api_key_sealed AS api_key_sealed FROM deai_scorer WHERE id = 1`, [],
  );
  const prevSealed = existing[0]?.api_key_sealed ?? null;
  const sealed = input.apiKey === undefined
    ? prevSealed
    : (input.apiKey && hasSecretKey() ? sealSecret(input.apiKey) : null);
  const rows = await query<{ id: number }>(
    `INSERT INTO deai_scorer (id, base_url, model, zhuque_gateway_url, zhuque_api_key_sealed, updated_at)
     VALUES (1, '', '', $1, $2, now())
     ON CONFLICT (id) DO UPDATE SET
       zhuque_gateway_url = EXCLUDED.zhuque_gateway_url,
       zhuque_api_key_sealed = EXCLUDED.zhuque_api_key_sealed,
       updated_at = now()
     RETURNING id`,
    [input.gatewayUrl.trim().replace(/\/+$/u, ""), sealed],
  );
  return rows.length > 0;
}

/**
 * 存密钥。空串 = 清掉。单例行不存在时补建：base_url/model 非空约束用空串占位（= 未配打分模型）。
 *
 * 没配 SKOOB_SECRET_KEY 时**明确失败**，不落库：否则运营点了保存、接口回 ok，
 * 而密钥被静默丢成 null，下次打开页面显示「未配置」——查不出是哪一步没生效。
 */
export async function saveDeaiStyleApiKey(apiKey: string): Promise<SaveStyleApiKeyResult> {
  if (apiKey && !hasSecretKey()) return "no_secret_key";
  const sealed = apiKey ? sealSecret(apiKey) : null;
  const rows = await query<{ id: number }>(
    `INSERT INTO deai_scorer (id, base_url, model, style_api_key_sealed, updated_at)
     VALUES (1, '', '', $1, now())
     ON CONFLICT (id) DO UPDATE SET style_api_key_sealed = EXCLUDED.style_api_key_sealed, updated_at = now()
     RETURNING id`,
    [sealed],
  );
  if (rows.length === 0) throw new Error("文风检查密钥没写进 deai_scorer。");
  return apiKey ? "saved" : "cleared";
}
