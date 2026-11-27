/**
 * 账号与会员 —— 对接后端 /api/v1/account/*
 *
 * 产品规范（定案）：
 *   **本端永远不做登录/注册表单——账号体系在中转站（OpenSkoob）。**
 * 唯一登录方式是 OAuth 授权跳转：
 *   网页端：本地 /oauth/start → 302 中转站 authorize（未注册用户会自然落到其注册页）
 *   → 授权后回调本地 /oauth/callback 写入凭证 → 302 回前端。
 *   桌面端（P0 密钥封堵 2026-10-12，客户端零 secret）：start 直连**云端**，
 *   回调与令牌交换都在云端完成，壳只经本机代理轮询领取交接码再换令牌。
 *
 * 后端实现见 packages/studio/src/api/user-routes.ts。
 */

import { API_ORIGIN, apiUrl, CREDENTIALS } from "./api-origin";
import { writeAuth, clearAuth, authHeaders } from "./auth-storage.js";

const BASE = apiUrl("/api/v1/account");

/**
 * 后端源地址。
 *
 * OAuth 跳转必须用它拼绝对地址：后端的 redirect_uri 指向自己的端口，
 * 若从前端端口发起而回调落在后端端口，state cookie 跨源丢失 → state_mismatch。
 * 同源部署时 API_ORIGIN 是空串，回落到当前 origin。
 */
function apiOrigin(): string {
  return API_ORIGIN || window.location.origin;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const requestAuth = authHeaders();
  const hadAuth = Boolean(requestAuth.Authorization);
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    credentials: CREDENTIALS,
    /*
     * 身份头必须带上。后端不持有任何登录态，认人只看
     * `Authorization` + `X-Skoob-User`——漏了这两个，账号接口
     * 一律判未登录，页面就永远停在登录墙上（实测踩过：授权明明成功，
     * 令牌也存下了，但 /account/status 还是回 loggedIn:false）。
     */
    headers: { "Content-Type": "application/json", ...requestAuth, ...init?.headers },
  });
  // 长效令牌体系下没有前端续期：401 = 会话到期，清登录态回登录墙。
  if (res.status === 401 && hadAuth && authHeaders().Authorization === requestAuth.Authorization) clearAuth();
  const json = (await res.json().catch(() => ({}))) as T & { message?: string };
  if (!res.ok) throw new Error(json.message || `账号接口 ${res.status}`);
  return json as T;
}

export interface AccountUser {
  readonly platformAdmin?: boolean;
  readonly role?: string;
  readonly username?: string;
  readonly email?: string;
}

export interface AccountStatus {
  readonly loggedIn: boolean;
  readonly user: AccountUser | null;
  readonly expiresAt: number | null;
  /** 中转站地址（登录/购买/领 key 都在那边）。 */
  readonly sub2apiUrl: string | null;
  /** 服务器进程启动标识：变了 = 后端重启/部署，前端永久缓存全清重拉。 */
  readonly serverBootId?: string;
  /**
   * 云端（官网）源地址。桌面授权登录的 start 目标必须直连云端——state/return/browser
   * 三枚 cookie 要落在云端域上（P0 密钥封堵：登录交换搬到云端，客户端零 secret）。
   * 由本机 /account/status 下发，省得前端硬编码；本机服务未就绪时回落默认值。
   */
  readonly cloudOrigin?: string;
  /**
   * 会员权益一次带全（isMember/plan/entitlements/stale）。
   * 首屏只发这一个请求；旧后端没这个字段时前端回落到 /membership 补一跳。
   */
  readonly membership?: MembershipStatus;
}

export interface MembershipStatus {
  readonly isMember: boolean;
  readonly loggedIn: boolean;
  readonly plan: string | null;
  readonly expiresAt: string | null;
  readonly entitlements: ReadonlyArray<string>;
  readonly stale: boolean;
  /** 与账户菜单同一次会员判定得到的页面权限。旧后端可不返回。 */
  readonly featureAccess?: Readonly<Record<string, boolean>>;
}

export function fetchAccountStatus(): Promise<AccountStatus> {
  return call<AccountStatus>("/status");
}

export function fetchMembership(force = false): Promise<MembershipStatus> {
  return call<MembershipStatus>(`/membership${force ? "?refresh=1" : ""}`);
}

/**
 * 登出。
 *
 * **本地令牌必须清掉**——登录态现在只存在浏览器里，后端不持有任何登录状态，
 * 所以不清就等于没登出：后续每个请求照样带着 Authorization 头。
 * 先把凭据交给后端撤销会话，再清本地；上游故障也不留本地登录态。
 */
export async function logout(): Promise<{ code?: number }> {
  try {
    return await call<{ code?: number }>("/logout", { method: "POST", body: "{}" });
  } finally {
    clearAuth();
  }
}

/**
 * 发起授权登录（唯一登录方式）。
 *
 * 整页跳转，不是 fetch —— 后端要 302 到中转站，并靠 cookie 存 state。
 * 网页端必须打到后端源地址：redirect_uri 指向后端端口，start 走代理会让
 * state cookie 落在前端端口，回调时读不到 → state_mismatch。
 * 桌面端例外：start 直连**云端**（cookie 要落云端域），见下方分支内注释。
 */
export const OAUTH_START_EVENT = "skoob:oauth-start";
export const OAUTH_ERROR_EVENT = "skoob:oauth-error";

/** 云端源地址的默认值：与 local-runtime.ts / local-cloud-proxy.ts 的兜底一致。 */
const DEFAULT_CLOUD_ORIGIN = "https://skoob.cc";
/**
 * 桌面流程的回跳地址：**只能给云端 own origin**。
 *
 * 云端的 frontendOrigins 白名单只认自己 / SKOOB_ALLOWED_ORIGINS / 开发端口，
 * 桌面 webview 的 127.0.0.1 不在其中——而且桌面流程本就不回跳页面：授权成功页
 * 由云端 callback 的桌面分支呈现，用户点「回到焚诀客户端」走 skoob:// 深链聚焦窗口。
 */

/**
 * 桌面授权登录的 start 目标：问本机 /account/status 要云端地址。
 *
 * 多这一跳本地请求（几十 ms）是值得的：云端地址成了部署参数而不是前端常量，
 * 改域名只改服务端。本机服务还没就绪时回落官网默认值。
 */
async function desktopCloudOrigin(): Promise<string> {
  try {
    const status = await fetchAccountStatus();
    const origin = status.cloudOrigin?.trim();
    if (origin) return new URL(origin).origin;
  } catch { /* 本机服务未就绪：回落默认云端地址 */ }
  return DEFAULT_CLOUD_ORIGIN;
}

export async function startOAuthLogin(returnTo?: string): Promise<void> {
  if (!window.dispatchEvent(new Event(OAUTH_START_EVENT, { cancelable: true }))) return;
  const verifier = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
  sessionStorage.setItem("skoob.oauth.verifier", verifier);
  const challenge = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))), (b) => b.toString(16).padStart(2, "0")).join("");
  // 桌面客户端：**开系统浏览器**授权（换账号、用浏览器里已有的登录态都在浏览器完成），
  // 壳凭 challenge 轮询领取交接码后正常换令牌（用户拍板 2026-10-07：不许写死在壳内）。
  if ((window as Window & { isTauri?: boolean }).isTauri) {
    /*
     * P0 密钥封堵（2026-10-12）：OAuth 登录交换整体搬到云端，客户端零 secret。
     * start 必须**直连云端**——state/return/browser 三枚 cookie 要落在 skoob.cc
     * 域上；经本机代理会被 DROP set-cookie 打断，浏览器里也就没有登录态可借用。
     * 轮询/交换仍打本机 BASE，由 local-cloud-proxy 转发到云端（本机不碰 secret）。
     */
    const cloud = await desktopCloudOrigin();
    const query = new URLSearchParams({ returnTo: `${cloud}/`, challenge, desktop: "1" });
    window.open(`${cloud}/api/v1/account/oauth/start?${query}`, "_blank");
    void pollDesktopHandoff(challenge, verifier);
    return;
  }
  const target = BASE.startsWith("http") ? BASE : `${apiOrigin()}${BASE}`;
  const query = new URLSearchParams({ returnTo: returnTo ?? window.location.href, challenge });
  window.location.href = `${target}/oauth/start?${query}`;
}

/** 桌面壳轮询：授权完成后从本机后端（代理到云端）领交接码 → 正常 exchange 换令牌 → 广播登录态变化。 */
async function pollDesktopHandoff(challenge: string, verifier: string): Promise<void> {
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (sessionStorage.getItem("skoob.oauth.verifier") !== verifier) return;
    try {
      /*
       * 必须是带 `/api/v1/account` 前缀的完整路径。本地后端的 SPA fallback 会把任何
       * 非 API 路径回成 index.html（200 + HTML）——短路径会让 res.ok 恒真、解析 JSON
       * 必错，轮询空转 10 分钟后静默失败（2026-10-07 上线以来的实际 bug：桌面登录
       * 从未领到过交接码）。该路径由 local-cloud-proxy 转发到云端领取。
       */
      const res = await fetch(`${BASE}/oauth/desktop-poll?challenge=${challenge}`, { cache: "no-store" });
      if (!res.ok) throw new Error("云端授权暂不可用");
      const json = (await res.json()) as { code?: string; error?: string };
      if (sessionStorage.getItem("skoob.oauth.verifier") !== verifier) return;
      if (json.error) {
        window.dispatchEvent(new CustomEvent(OAUTH_ERROR_EVENT, { detail: oauthReasonText(json.error) }));
        return;
      }
      if (!json.code) continue;
      const auth = await call<{ token: string; userId: string }>("/oauth/exchange", {
        method: "POST",
        body: JSON.stringify({ code: json.code, verifier }),
      });
      if (sessionStorage.getItem("skoob.oauth.verifier") !== verifier) return;
      sessionStorage.removeItem("skoob.oauth.verifier");
      writeAuth({ token: auth.token, userId: auth.userId });
      return;
    } catch {
      if (sessionStorage.getItem("skoob.oauth.verifier") !== verifier) return;
      window.dispatchEvent(new CustomEvent(OAUTH_ERROR_EVENT, { detail: "授权连接失败，请检查网络后重新授权。" }));
      return;
    }
  }
  window.dispatchEvent(new CustomEvent(OAUTH_ERROR_EVENT, { detail: "授权等待已超时，请重新授权。" }));
}

/** OAuth 回调带回来的结果（后端把它拼在 returnTo 的 query 上）。 */
export interface OAuthResult {
  readonly ok: boolean;
  readonly reason?: string;
}

/** 解析回跳 query 的结果：要存什么、地址栏该剩什么。 */
export interface OAuthHandoff {
  readonly result: OAuthResult | null;
  /** 要写进 localStorage 的令牌；没有则不写。 */
  readonly auth: { readonly token: string; readonly userId: string } | null;
  /** 清理后的 query（不含前导 ?）。result 为 null 时不必改地址栏。 */
  readonly cleanedSearch: string;
}

/** 清理旧版回跳参数；URL 中的 token/uid 不再建立登录态。 */
export function parseOAuthHandoff(search: string): OAuthHandoff {
  const params = new URLSearchParams(search);
  const oauth = params.get("oauth");
  if (!oauth) return { result: null, auth: null, cleanedSearch: params.toString() };

  const reason = params.get("reason") ?? undefined;
  const ok = oauth === "success";

  for (const key of ["oauth", "reason", "token", "uid"]) params.delete(key);

  return {
    result: { ok: false, reason: reason ?? (ok ? "handoff_expired" : undefined) },
    // 旧式 URL 令牌不再作为登录凭据，必须完成浏览器绑定的一次性交接。
    auth: null,
    cleanedSearch: params.toString(),
  };
}

/*
 * 消费发生在 main.tsx（渲染之前），但想展示「授权成功」的是页面。
 * 结果在这里暂存一次，让第一个来问的页面取走——否则页面调用时 URL 早已
 * 清干净，永远看不到提示。
 */
let pendingResult: OAuthResult | null = null;

/** 页面读取渲染前完成的一次性授权结果；兼容清理旧版回跳地址。 */
export function consumeOAuthResult(): OAuthResult | null {
  const { result, auth, cleanedSearch } = parseOAuthHandoff(window.location.search);
  if (!result) {
    const held = pendingResult;
    pendingResult = null;
    return held;
  }
  if (auth) writeAuth(auth);
  window.history.replaceState(
    null, "",
    `${window.location.pathname}${cleanedSearch ? `?${cleanedSearch}` : ""}${window.location.hash}`,
  );
  pendingResult = result;
  return result;
}

/** 渲染前消费一次性凭证。令牌仅从受保护的响应体交接，不进入 URL。 */
export async function completeOAuthLogin(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("handoff");
  if (!code) { consumeOAuthResult(); return; }
  for (const key of ["handoff", "oauth", "reason", "token", "uid"]) params.delete(key);
  window.history.replaceState(null, "", `${window.location.pathname}${params.size ? `?${params}` : ""}${window.location.hash}`);
  try {
    // 后端可能仍回 refreshToken/expiresIn（兼容旧网关）：长效令牌体系一律不收不存。
    const auth = await call<{ token: string; userId: string }>("/oauth/exchange", { method: "POST", body: JSON.stringify({ code, verifier: sessionStorage.getItem("skoob.oauth.verifier") }) });
    sessionStorage.removeItem("skoob.oauth.verifier");
    writeAuth({ token: auth.token, userId: auth.userId });
    pendingResult = { ok: true };
  } catch {
    pendingResult = { ok: false, reason: "handoff_expired" };
  }
}

/** OAuth 失败原因 → 人话。 */
export function oauthReasonText(reason: string | undefined): string {
  switch (reason) {
    case "handoff_expired":
      return "授权交接已失效，请重新登录。";
    case "state_expired":
      return "授权已过期或浏览器未保留授权状态，请重新授权登录。";
    case "state_mismatch":
      return "授权状态校验失败，请从当前页面重新授权登录。";
    case "token_failed":
      return "换取令牌失败，请确认中转站的 OAuth client 配置（client_id / client_secret）。";
    case "upstream_unavailable":
      return "暂时无法连接中转站，请检查本地网络或代理后重新授权登录。";
    case "access_denied":
      return "你在中转站取消了授权。";
    default:
      return reason ? `授权失败：${reason}` : "授权失败";
  }
}

/**
 * 深链中转站收银台，带上套餐预选参数。
 *
 * 中转站按 plan_id 预选套餐；即使它忽略参数，也能正常落到收银页。
 */
export function openCheckout(
  sub2apiUrl: string | null,
  planId: string,
  numericPlanId?: number,
): void {
  openRelay(sub2apiUrl, "purchase", {
    order_type: "subscription",
    plan: planId,
    ...(numericPlanId ? { plan_id: String(numericPlanId) } : {}),
  });
}

/** 直开中转站的页面（注册/购买/领 key 都在那边完成）。 */
export function openRelay(
  sub2apiUrl: string | null,
  path: "register" | "login" | "purchase" | "redeem" | "token" | "",
  query?: Record<string, string>,
): void {
  const base = (sub2apiUrl || "https://gaotk.com").replace(/\/$/, "");
  const qs = query ? `?${new URLSearchParams(query).toString()}` : "";
  window.open(`${base}/${path}${qs}`, "_blank", "noopener");
}
