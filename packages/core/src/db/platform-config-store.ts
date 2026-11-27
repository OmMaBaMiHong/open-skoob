/**
 * 平台级配置（KV）—— 运营配置归数据库，环境变量只做本地开发兜底。
 *
 * 做平台不能靠 env 存配置：换机器要重铺、改一个值要重启、审计无从谈起。
 * 这里放的是**平台级单例**的运营配置（首个：OAuth 客户端密钥），
 * 与 deai_scorer、llm_provider 那些"平台单例表"同一族，只是形状是 KV。
 */
import { queryStrict } from "./pool.js";

export async function getPlatformConfig(key: string): Promise<string | null> {
  const rows = await queryStrict<{ value: string }>(
    `SELECT value FROM platform_config WHERE key = $1`,
    [key],
  );
  return rows[0]?.value ?? null;
}

export async function setPlatformConfig(key: string, value: string): Promise<void> {
  await queryStrict(
    `INSERT INTO platform_config (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, value],
  );
}
