/**
 * 前端登录态 —— OAuth 回跳的接住、存取与请求头。
 *
 * 后端 oauth/callback 把 token 放在回跳 query 里（`?oauth=success&token=..&uid=..`），
 * 浏览器端必须有人接住：存进 localStorage、从地址栏抹掉、之后每个 /api 请求带上
 * `Authorization: Bearer` + `X-Skoob-User`。这半边此前没人实现——登录链路在
 * 「回到前端」这一步断掉，所有请求永远 401。
 *
 * token 只进 localStorage（XSS 面与既有形态一致），不进 cookie：后端身份是
 * 「逐请求头解析」的，不认服务端会话。
 */

const TOKEN_KEY = "skoob_auth_token";
const UID_KEY = "skoob_auth_uid";

export function readAuthToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY)?.trim() || null;
  } catch {
    return null;
  }
}

export function readAuthUid(): string | null {
  try {
    return window.localStorage.getItem(UID_KEY)?.trim() || null;
  } catch {
    return null;
  }
}

export function storeAuthToken(token: string, uid: string): void {
  window.localStorage.setItem(TOKEN_KEY, token.trim());
  window.localStorage.setItem(UID_KEY, uid.trim());
}

export function clearAuthToken(): void {
  window.localStorage.removeItem(TOKEN_KEY);
  window.localStorage.removeItem(UID_KEY);
}

export function isLoggedIn(): boolean {
  return Boolean(readAuthToken() && readAuthUid());
}

/**
 * 接住 oauth/callback 的回跳参数。
 *
 * 在应用渲染前调用一次：token/uid 入库（localStorage），`oauth=*` 与
 * `token/uid` 从地址栏抹掉（刷新/分享链接不泄漏凭据），然后让 SPA 正常
 * 按 hash 路由走。hash 路由下回跳是 `/?oauth=..&token=..#/library`，
 * 所以读的是 location.search。
 */
export function captureOAuthHandoff(): void {
  if (typeof window === "undefined") return;
  const search = window.location.search;
  if (!search || !search.includes("oauth=")) return;

  const params = new URLSearchParams(search);
  if (params.get("oauth") !== "success") {
    // 失败回跳（oauth=error&reason=..）：只清地址栏，让页面照常渲染，由
    // 调用方（登录触发点）据 reason 提示。
    if (params.get("oauth") === "error") {
      window.history.replaceState(null, "", window.location.pathname + window.location.hash);
    }
    return;
  }

  const token = params.get("token")?.trim();
  const uid = params.get("uid")?.trim();
  if (token && uid) {
    storeAuthToken(token, uid);
  }
  window.history.replaceState(null, "", window.location.pathname + window.location.hash);
}

/** 所有 /api 请求都要带的身份头；未登录返回空对象（请求照发，由后端 401）。 */
export function authHeaders(): Record<string, string> {
  const token = readAuthToken();
  const uid = readAuthUid();
  if (!token || !uid) return {};
  return { Authorization: `Bearer ${token}`, "X-Skoob-User": uid };
}
