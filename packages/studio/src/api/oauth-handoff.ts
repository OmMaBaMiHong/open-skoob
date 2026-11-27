import { createHash, randomBytes } from "node:crypto";
import { queryStrict } from "@skoob/core/db";

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Cookies share a host across ports. Developer environments must not overwrite
 * each other's OAuth state when both authorization flows are open. */
export function oauthCookieName(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.SKOOB_DEV_DATA_SOURCES === "1" ? `${name}_${env.SKOOB_DATA_SOURCE || "local"}` : name;
}

/** 本机端口随实际服务走；外网反代仍使用显式配置的公开地址。 */
export function oauthCallbackUrl(requestUrl: string, publicBase = process.env.SKOOB_PUBLIC_BASE_URL): string {
  const request = new URL(requestUrl);
  const configured = publicBase ? new URL(publicBase) : null;
  const isLoopback = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const base = configured && !(isLoopback(request) && isLoopback(configured))
    ? configured.toString().replace(/\/$/, "") : request.origin;
  return `${base}/api/v1/account/oauth/callback`;
}

export function frontendOrigins(requestUrl: string): string[] {
  const configured = process.env.SKOOB_ALLOWED_ORIGINS?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  const own = new URL(requestUrl).origin;
  const local = process.env.NODE_ENV !== "production"
    ? ["9002", "9003"].flatMap(port => [`http://localhost:${port}`, `http://127.0.0.1:${port}`]) : [];
  return [...new Set([own, ...configured, ...local])];
}

/** 与 CORS 来源一致；不接受 Referer 自动授予回跳资格。 */
export function safeOAuthReturn(value: string, requestUrl: string): string | null {
  if (/[\\\r\n]/u.test(value) || value.startsWith("//")) return null;
  try {
    const url = new URL(value || "/settings/account", requestUrl);
    // 分离开发服务的 API 首页不承载登录界面；桌面及统一部署仍回同源。
    if (!value && process.env.NODE_ENV !== "production" && process.env.SKOOB_SERVE_WEB !== "1"
      && ["localhost", "127.0.0.1"].includes(url.hostname)) url.port = "9002";
    if (!/^https?:$/u.test(url.protocol) || url.username || url.password) return null;
    return frontendOrigins(requestUrl).includes(url.origin) ? url.toString() : null;
  } catch { return null; }
}

export interface OAuthHandoffPayload {
  token: string;
  userId: string;
  /**
   * sub2api 的 refresh token。受限 OAuth 令牌 1h 过期（全量面板令牌 24h），
   * 前端靠它静默续期；对接旧版后端（不回 refresh_token）时缺省，行为退回"过期重登"。
   */
  refreshToken?: string;
  /** access token 有效期（秒），用于前端判断要不要提前续期。 */
  expiresIn?: number;
}

export async function issueOAuthHandoff(payload: OAuthHandoffPayload, browser: string): Promise<string> {
  const code = randomBytes(32).toString("base64url");
  await queryStrict("DELETE FROM oauth_handoff WHERE expires_at <= now()", []);
  await queryStrict(
    "INSERT INTO oauth_handoff(code_hash,browser_hash,payload,expires_at) VALUES ($1,$2,$3::jsonb,now()+interval '60 seconds')",
    [hash(code), browser, JSON.stringify(payload)],
  );
  return code;
}

/** DELETE RETURNING 保证多实例并发也只能消费一次，且绑定发起登录的浏览器。 */
export async function consumeHandoff(code: string, browser: string): Promise<OAuthHandoffPayload | null> {
  if (!code || !browser) return null;
  const rows = await queryStrict<{ payload: { token: string; userId: string } }>(
    "DELETE FROM oauth_handoff WHERE code_hash=$1 AND browser_hash=$2 AND expires_at>now() RETURNING payload",
    [hash(code), hash(browser)],
  );
  return rows[0]?.payload ?? null;
}
