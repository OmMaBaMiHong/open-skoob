/**
 * 用户的模型凭证与模型选择。
 *
 * 取代 `.skoob/secrets.json`（明文、全局）与 `skoob.json` 里的
 * `llm.services` / `defaultModel` / `modelOverrides`（全局）。理由见
 * 023_user_credential.sql 的表头：一个人的 key 被另一个人用去烧钱，
 * 一个人改模型让另一个人正在跑的创作换了模型。
 *
 * ── 这个模块的一条硬规矩 ──
 *
 * 明文 key 只从两个函数出去，都是给**发请求的那一刻**用的：
 *   {@link resolveApiKey}      取一把（绝大多数调用走这条）
 *   {@link resolveAllApiKeys}  取全部，仅供模型路由——它是同步解析的，
 *                              没法一把一把地 await
 * 面向接口的读取一律走 {@link listUserCredentials}，只带后四位。
 * 别再加第三个出口：那种入口一旦有，迟早会被某个调试路由 return 出去。
 */
import { queryStrict, query, requirePool } from "./pool.js";
import type { PoolClient } from "pg";
import { sealSecret, openSecret, keyTail, hasSecretKey } from "./secret-box.js";
import type { RentalVideoPaths } from "../llm/rental-video-service.js";
import type { CredentialReference,CredentialConnectionSnapshot } from "../llm/credential-port.js";

export type CredentialSource = "byok" | "platform";

/** 对外可见的凭证：**没有明文**，只有后四位。 */
export interface UserCredential {
  readonly id: string;
  readonly userId: string;
  readonly serviceKey: string;
  readonly label: string;
  readonly baseUrl: string;
  readonly last4: string;
  readonly source: CredentialSource;
  readonly upstreamId: string | null;
  /** 我们替他建的（删除要连上游一起吊销）还是他本来就有的（只在本地移除）。 */
  readonly issuedByUs: boolean;
  readonly status: string;
  readonly expiresAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastUsedAt: string | null;
}

interface RawCredential {
  id: string; user_id: string; service_key: string; label: string; base_url: string;
  api_key_last4: string; source: string; upstream_id: string | null;
  issued_by_us: boolean; status: string;
  expires_at: string | null; created_at: string; updated_at: string; last_used_at: string | null;
}

const PUBLIC_COLUMNS = `
  id::text AS id, user_id, service_key, label, base_url, api_key_last4,
  source, upstream_id, issued_by_us, status,
  to_char(expires_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS expires_at,
  to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS created_at,
  to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS updated_at,
  to_char(last_used_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS last_used_at
`;

function toCredential(r: RawCredential): UserCredential {
  return {
    id: r.id, userId: r.user_id, serviceKey: r.service_key, label: r.label,
    baseUrl: r.base_url, last4: r.api_key_last4,
    source: r.source === "platform" ? "platform" : "byok",
    upstreamId: r.upstream_id, issuedByUs: r.issued_by_us, status: r.status, expiresAt: r.expires_at,
    createdAt: r.created_at, updatedAt: r.updated_at, lastUsedAt: r.last_used_at,
  };
}

export interface PutCredentialInput {
  readonly userId: string;
  readonly serviceKey: string;
  readonly apiKey: string;
  readonly label?: string;
  readonly baseUrl?: string;
  readonly source?: CredentialSource;
  readonly upstreamId?: string | null;
  /** 默认 false：不是我们建的，删除时不碰上游。 */
  readonly issuedByUs?: boolean;
  readonly expiresAt?: string | null;
}

/**
 * 存一把 key。同一个人同一家服务商已有在用的 key 时**替换**它。
 *
 * 替换而不是并存：一个人在一家服务商下同时有两把在用的 key，就得回答
 * 「这次调用该用哪把」——那个问题没有好答案，不如不让它出现。
 */
export async function putUserCredential(input: PutCredentialInput, client?: PoolClient): Promise<UserCredential> {
  const apiKey = input.apiKey.trim();
  if (!apiKey) throw new Error("API key 不能为空。");
  const serviceKey = input.serviceKey.trim();
  if (!serviceKey) throw new Error("必须指定服务商。");

  const execute = client
    ? async (sql: string, params: ReadonlyArray<unknown>): Promise<RawCredential[]> => (await client.query<RawCredential>(sql, [...params])).rows
    : queryStrict<RawCredential>;
  const rows = await execute(
    `WITH credential AS (INSERT INTO user_credential
       (user_id, service_key, label, base_url, api_key_cipher, api_key_last4,
        source, upstream_id, issued_by_us, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (user_id, service_key) WHERE status = 'active'
     DO UPDATE SET
       label = EXCLUDED.label, base_url = EXCLUDED.base_url,
       api_key_cipher = EXCLUDED.api_key_cipher, api_key_last4 = EXCLUDED.api_key_last4,
       source = EXCLUDED.source, upstream_id = EXCLUDED.upstream_id,
       issued_by_us = EXCLUDED.issued_by_us,
       expires_at = EXCLUDED.expires_at, updated_at = now()
     RETURNING ${PUBLIC_COLUMNS}),
     service_registration AS (
       INSERT INTO user_model_config (user_id, services)
       SELECT user_id, jsonb_build_array(jsonb_build_object(
         'service', 'custom', 'name', substring(service_key FROM 8), 'baseUrl', btrim(base_url)
       ))
       FROM credential
       WHERE service_key LIKE 'custom:%' AND length(service_key) > 7 AND btrim(base_url) <> ''
       ON CONFLICT (user_id) DO UPDATE SET
         services = user_model_config.services || EXCLUDED.services, updated_at = now()
       WHERE NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(user_model_config.services) entry
         WHERE entry->>'service' = 'custom' AND entry->>'name' = EXCLUDED.services->0->>'name'
       )
     )
     SELECT * FROM credential`,
    [
      input.userId, serviceKey, input.label ?? "", input.baseUrl ?? "",
      sealSecret(apiKey), keyTail(apiKey),
      input.source ?? "byok", input.upstreamId ?? null, input.issuedByUs ?? false,
      input.expiresAt ?? null,
    ],
  );
  return toCredential(rows[0]!);
}

/** 这个人配了哪些 key。只回后四位——接口层拿不到明文。 */
export async function listUserCredentials(userId: string): Promise<ReadonlyArray<UserCredential>> {
  const rows = await query<RawCredential>(
    `SELECT ${PUBLIC_COLUMNS} FROM user_credential
     WHERE user_id = $1 AND status = 'active' ORDER BY service_key`,
    [userId],
  );
  return rows.map(toCredential);
}

/**
 * 吊销。保留行（status='revoked'），不物理删。
 *
 * 返回被吊销的那行——平台代开的 key 需要 upstreamId 去中转站那边一并作废，
 * 只在本地删掉一行等于漏了一把还活着的钥匙。
 */
export async function revokeUserCredential(
  userId: string,
  serviceKey: string,
): Promise<UserCredential | null> {
  const rows = await queryStrict<RawCredential>(
    `UPDATE user_credential SET status = 'revoked', updated_at = now()
     WHERE user_id = $1 AND service_key = $2 AND status = 'active'
     RETURNING ${PUBLIC_COLUMNS}`,
    [userId, serviceKey],
  );
  return rows[0] ? toCredential(rows[0]) : null;
}

/** 删除服务及其使用配置；历史书稿、工作流事件与计费记录保留。 */
export async function removeUserService(userId: string, serviceKey: string): Promise<void> {
  const client = await requirePool().connect();
  try {
    await client.query("BEGIN");
    await client.query(`UPDATE user_model_config SET
      services = COALESCE((SELECT jsonb_agg(entry) FROM jsonb_array_elements(services) entry
        WHERE (CASE WHEN entry->>'service' = 'custom' THEN 'custom:' || COALESCE(entry->>'name', 'Custom') ELSE entry->>'service' END) <> $2), '[]'::jsonb),
      overrides = COALESCE((SELECT jsonb_object_agg(key, value) FROM jsonb_each(overrides)
        WHERE COALESCE(value->>'service', '') <> $2
          AND NOT (COALESCE(service_key = $2, false) AND (jsonb_typeof(value) = 'string' OR COALESCE(value->>'service', '') = ''))), '{}'::jsonb),
      default_model = CASE WHEN service_key = $2 THEN NULL ELSE default_model END,
      bulk_model = CASE WHEN service_key = $2 THEN NULL ELSE bulk_model END,
      service_key = CASE WHEN service_key = $2 THEN NULL ELSE service_key END,
      updated_at = now() WHERE user_id = $1`, [userId, serviceKey]);
    await client.query(`UPDATE user_credential SET status = 'revoked', updated_at = now()
      WHERE user_id = $1 AND service_key = $2 AND status = 'active'`, [userId, serviceKey]);
    await client.query(`UPDATE book SET config = jsonb_set(config, '{creationLoop}',
      (config->'creationLoop') - 'service' - 'model'), updated_at = now()
      WHERE owner_user_id = $1 AND config->'creationLoop'->>'service' = $2`, [userId, serviceKey]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

/**
 * 取明文 key —— **发请求那一刻**才调用。
 *
 * 顺手更新 last_used_at：用户要能看出哪把 key 还在用、哪把可以删了。
 * 这个更新失败不该拦住调用（它只是记账），所以走 query 不走 queryStrict。
 */
export async function resolveApiKey(userId: string, serviceKey: string, reference?: CredentialReference): Promise<string | null> {
  if (!hasSecretKey()) return null;
  if (reference) {
    if (reference.serviceKey !== serviceKey) return null;
    const snapshots = await queryStrict<{ api_key_cipher: Buffer; credential_id: string }>(
      `SELECT api_key_cipher,credential_id::text FROM user_credential_reference
       WHERE id=$1 AND user_id=$2 AND service_key=$3 AND credential_id=$4
         AND (source_expires_at IS NULL OR source_expires_at>now())`,
      [reference.id,userId,serviceKey,reference.credentialId]);
    const snapshot=snapshots[0];
    if (!snapshot) return null;
    // Single-table reads preserve the explicit revoke/delete/expiry facts. A
    // replacement keeps the original row active; its old encrypted version stays resolvable.
    const original = await queryStrict<{ id:string }>(`SELECT id::text FROM user_credential
      WHERE id=$1 AND user_id=$2 AND service_key=$3 AND status='active'
        AND (expires_at IS NULL OR expires_at>now())`,[snapshot.credential_id,userId,serviceKey]);
    if (!original[0]) return null;
    try {
      const key=openSecret(snapshot.api_key_cipher);
      void query("UPDATE user_credential_reference SET last_used_at=now() WHERE id=$1 AND user_id=$2",[reference.id,userId]);
      return key;
    } catch {
      return null;
    }
  }
  const rows = await query<{ api_key_cipher: Buffer }>(
    `SELECT api_key_cipher FROM user_credential
     WHERE user_id = $1 AND service_key = $2 AND status = 'active'
       AND (expires_at IS NULL OR expires_at > now())`,
    [userId, serviceKey],
  );
  const cipher = rows[0]?.api_key_cipher;
  if (!cipher) return null;
  void query(
    `UPDATE user_credential SET last_used_at = now()
     WHERE user_id = $1 AND service_key = $2 AND status = 'active'`,
    [userId, serviceKey],
  );
  try {
    return openSecret(cipher);
  } catch (error) {
    // 解不开通常意味着换过 SKOOB_SECRET_KEY。说清楚，别让它表现成「key 无效」。
    console.warn(
      `[credential] 解密失败（user=${userId} service=${serviceKey}）：`
      + `${error instanceof Error ? error.message : String(error)}`
      + "——多半是 SKOOB_SECRET_KEY 变了，需要重新配置这把 key。",
    );
    return null;
  }
}

/** Capture an immutable encrypted version without introducing another plaintext exit. */
export async function captureUserCredentialReference(userId: string, serviceKey: string, client?: PoolClient): Promise<CredentialReference | null> {
  type ReferenceRow={id:string;credential_id:string;service_key:string};
  const execute = client
    ? async (sql:string,params:ReadonlyArray<unknown>):Promise<ReferenceRow[]> => (await client.query<ReferenceRow>(sql,[...params])).rows
    : queryStrict<ReferenceRow>;
  const rows=await execute(`INSERT INTO user_credential_reference
    (user_id,credential_id,service_key,cipher_revision,api_key_cipher,source_updated_at,source_expires_at,upstream_id)
    SELECT user_id,id,service_key,md5(api_key_cipher),api_key_cipher,updated_at,expires_at,upstream_id FROM user_credential
    WHERE user_id=$1 AND service_key=$2 AND status='active' AND (expires_at IS NULL OR expires_at>now())
    ON CONFLICT(user_id,credential_id,cipher_revision) DO UPDATE SET credential_id=EXCLUDED.credential_id
    RETURNING id::text,credential_id::text,service_key`,[userId,serviceKey]);
  const row=rows[0];
  return row ? {id:row.id,credentialId:row.credential_id,serviceKey:row.service_key} : null;
}

/** Keep the submitted cipher version and endpoint in the same MVCC snapshot. */
export async function captureUserCredentialConnection(userId:string,serviceKey:string):Promise<(CredentialConnectionSnapshot & { serviceEntry?: ServiceEntry }) | null> {
  const client=await requirePool().connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const reference=await captureUserCredentialReference(userId,serviceKey,client);
    if (!reference) { await client.query("COMMIT");return null; }
    const credentials=await client.query<{base_url:string}>(`SELECT base_url FROM user_credential
      WHERE id=$1 AND user_id=$2 AND service_key=$3`,[reference.credentialId,userId,serviceKey]);
    const models=await client.query<{services:ServiceEntry[]|null}>("SELECT services FROM user_model_config WHERE user_id=$1",[userId]);
    const serviceEntry = models.rows[0]?.services?.find(entry => entry.service === serviceKey || serviceKey === `custom:${entry.name}`);
    // Preserve the existing host priority, including an explicit model-service URL.
    const configuredBaseUrl=serviceEntry?.baseUrl?.trim()||credentials.rows[0]?.base_url.trim()||null;
    await client.query("COMMIT");
    return {reference,configuredBaseUrl,serviceEntry};
  } catch(error) {
    await client.query("ROLLBACK");throw error;
  } finally { client.release(); }
}

/**
 * 这个人所有在用的 key，明文，serviceKey → apiKey。
 *
 * 只给一种调用者用：**模型路由**。`resolveOverrideConfig` 是同步的，
 * 要在构造 pipeline 之前就把「路由指向别家服务商时用哪把 key」备好，
 * 没法一把一把地 await。
 *
 * 它是这个模块里唯一批量吐明文的口子，所以：不进 HTTP 响应、不进日志、
 * 不落盘。加新调用点之前先问一句——能不能改用 {@link resolveApiKey}
 * 只取需要的那一把。
 */
export async function resolveAllApiKeys(userId: string): Promise<Record<string, string>> {
  if (!hasSecretKey()) return {};
  const rows = await query<{ service_key: string; api_key_cipher: Buffer }>(
    `SELECT service_key, api_key_cipher FROM user_credential
     WHERE user_id = $1 AND status = 'active'
       AND (expires_at IS NULL OR expires_at > now())`,
    [userId],
  );
  const out: Record<string, string> = {};
  for (const row of rows) {
    try {
      out[row.service_key] = openSecret(row.api_key_cipher);
    } catch {
      // 解不开的（多半换过 SKOOB_SECRET_KEY）当作没配，别让一把坏 key
      // 连累整张表。resolveApiKey 那边会打出具体原因。
    }
  }
  return out;
}

/* ── 模型选择 ── */

export interface ServiceEntry {
  readonly service: string;
  readonly name?: string;
  /** Server-managed reference to an existing execution profile. */
  readonly runtimeProfilePath?: string;
  readonly sshEndpoint?: string;
  readonly rentalPaths?: RentalVideoPaths;
  readonly baseUrl?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly apiFormat?: "chat" | "responses";
  readonly stream?: boolean;
}

/**
 * 模型路由的取值：只换模型（字符串），或**连服务商一起换**（对象）。
 *
 * 对象形态才是完整的：模型自带它该走哪家。裸字符串走默认服务商——那正是
 * 「模型和路由分成两个字段」的老形状，会飘（在 A 家的列表里选的模型，配着
 * B 家的服务商，请求打过去人家不认识）。新写的配置一律用对象形态。
 */
export type ModelRouteValue = string | {
  readonly model: string;
  readonly service?: string;
};

export interface UserModelConfig {
  readonly userId: string;
  readonly serviceKey: string | null;
  readonly defaultModel: string | null;
  readonly bulkModel: string | null;
  readonly overrides: Readonly<Record<string, ModelRouteValue>>;
  readonly services: ReadonlyArray<ServiceEntry>;
  readonly updatedAt: string | null;
}

const EMPTY_MODEL_CONFIG = (userId: string): UserModelConfig => ({
  userId, serviceKey: null, defaultModel: null, bulkModel: null,
  overrides: {}, services: [], updatedAt: null,
});

interface RawModelConfig {
  user_id: string; service_key: string | null; default_model: string | null;
  bulk_model: string | null; overrides: Record<string, ModelRouteValue> | null;
  services: ServiceEntry[] | null; updated_at: string | null;
}

export async function readUserModelConfig(userId: string): Promise<UserModelConfig> {
  const rows = await query<RawModelConfig>(
    `SELECT user_id, service_key, default_model, bulk_model, overrides, services,
            to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS updated_at
     FROM user_model_config WHERE user_id = $1`,
    [userId],
  );
  const r = rows[0];
  if (!r) return EMPTY_MODEL_CONFIG(userId);
  return {
    userId: r.user_id, serviceKey: r.service_key, defaultModel: r.default_model,
    bulkModel: r.bulk_model, overrides: r.overrides ?? {}, services: r.services ?? [],
    updatedAt: r.updated_at,
  };
}

export interface SaveModelConfigInput {
  readonly serviceKey?: string | null;
  readonly defaultModel?: string | null;
  readonly bulkModel?: string | null;
  readonly overrides?: Readonly<Record<string, ModelRouteValue>>;
  readonly services?: ReadonlyArray<ServiceEntry>;
  readonly upsertService?: ServiceEntry;
}

/**
 * 保存模型选择。**局部更新**：没带的字段保持原样。
 *
 * 整体替换会让「只想改一下批量模型」的请求顺手把 overrides 清空——
 * 这类事故在 book.json 上已经发生过一次（见 creationLoop 的 merge not replace）。
 *
 * ── 「没带」和「清空」是两件事 ──
 *
 * 原来两者都变成 SQL 里的 null，再被 COALESCE 当成「保持原样」——于是字段
 * 一旦设过就**再也清不掉**。删掉当前默认服务商时想把 serviceKey 一起清空，
 * 结果留下一个指向已删服务商的值，下次调用打不通还看不出为什么。
 *
 * 现在按**字段在不在** patch 里判断：`in` 为真就是显式赋值（null = 清空），
 * 不在就保持原样。多传一个「要不要动这一列」的布尔进 SQL。
 */
export async function saveUserModelConfig(
  userId: string,
  patch: SaveModelConfigInput,
  client?: PoolClient,
): Promise<UserModelConfig> {
  const touches = (key: keyof SaveModelConfigInput): boolean => key in patch;
  const execute = client
    ? async (sql: string, params: ReadonlyArray<unknown>): Promise<RawModelConfig[]> => (await client.query<RawModelConfig>(sql, [...params])).rows
    : queryStrict<RawModelConfig>;
  const rows = await execute(
    `INSERT INTO user_model_config (user_id, service_key, default_model, bulk_model, overrides, services)
     VALUES ($1, $2, $3, $4, COALESCE($5::jsonb, '{}'::jsonb), COALESCE($6::jsonb, '[]'::jsonb))
     ON CONFLICT (user_id) DO UPDATE SET
       service_key   = CASE WHEN $7  THEN $2         ELSE user_model_config.service_key   END,
       default_model = CASE WHEN $8  THEN $3         ELSE user_model_config.default_model END,
       bulk_model    = CASE WHEN $9  THEN $4         ELSE user_model_config.bulk_model    END,
       overrides     = CASE WHEN $10 THEN $5::jsonb  ELSE user_model_config.overrides     END,
       services      = CASE
         WHEN $12::text IS NOT NULL THEN
           (SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
            FROM jsonb_array_elements(user_model_config.services) AS item WHERE item->>'service' IS DISTINCT FROM $12::text) || $6::jsonb
         WHEN $11 THEN $6::jsonb
         ELSE user_model_config.services END,
       updated_at    = now()
     RETURNING user_id, service_key, default_model, bulk_model, overrides, services,
               to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS updated_at`,
    [
      userId,
      patch.serviceKey ?? null,
      patch.defaultModel ?? null,
      patch.bulkModel ?? null,
      patch.overrides ? JSON.stringify(patch.overrides) : null,
      patch.upsertService ? JSON.stringify([patch.upsertService]) : patch.services ? JSON.stringify(patch.services) : null,
      touches("serviceKey"), touches("defaultModel"), touches("bulkModel"),
      touches("overrides"), touches("services"), patch.upsertService?.service ?? null,
    ],
  );
  const r = rows[0]!;
  return {
    userId: r.user_id, serviceKey: r.service_key, defaultModel: r.default_model,
    bulkModel: r.bulk_model, overrides: r.overrides ?? {}, services: r.services ?? [],
    updatedAt: r.updated_at,
  };
}

/** 同一次保存提交凭证和模型配置，任一写入失败都保留旧配置。 */
export async function saveUserCredentialAndModelConfig(
  credential: PutCredentialInput,
  patch: SaveModelConfigInput,
): Promise<UserModelConfig> {
  const client = await requirePool().connect();
  try {
    await client.query("BEGIN");
    await putUserCredential(credential, client);
    const config = await saveUserModelConfig(credential.userId, patch, client);
    await client.query("COMMIT");
    return config;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}
