/**
 * 本地客户端的"平台数据走云端"：这几类接口原样转发到云端，前端不用区分。
 *
 * 只转平台独有的数据——扫榜/脑洞/评测（天魔）、人物原型（白金分身）、流派、公告、
 * 朱雀检测（平台统一配置）、套餐与权益展示目录。用户自己的书、图谱、智能体都在本机。
 * 请求带着用户自己的令牌过去，云端照常用中转站验证、按会员权益放行。
 */
import type { Hono, MiddlewareHandler } from "hono";
import { frontendOrigins } from "./oauth-handoff.js";
import { resolveCloudOrigin } from "./runtime-env.js";

// per-API 云端路由（2026-11-18 用户裁决）：天魔收窄到平台独有的子路径，
// 本地任务创建与账号会话留在本机，不因共享前缀被转走。
const PREFIXES = ["/api/v1/tianmo/hotboard/", "/api/v1/tianmo/hotboards/", "/api/v1/tianmo/model-eval/reports", "/api/v1/tianmo/brainstorm/cards", "/api/v1/genres/"];
// 桌面授权登录（P0 密钥封堵，2026-10-12）：登录交换搬到云端后，这两个**无 cookie 依赖**的
// JSON 端点经本机代理转云端。start/callback 不走代理——302 + set-cookie 会被
// DROP_RESPONSE_HEADERS 打断，必须由客户端直连云端（cookie 要落云端域）。
// **只放这两条**：/account/status、/membership、/logout 等仍读本地库——会员权益与
// 本地会话在本地，这是 1d6f53595 修复的根基，不能搬。
const DESKTOP_OAUTH_POLL_PATH = "/api/v1/account/oauth/desktop-poll";
const OAUTH_EXCHANGE_PATH = "/api/v1/account/oauth/exchange";
const EXACT = new Set([
  "/api/v1/tianmo", "/api/v1/genres", "/api/v1/agent-prototypes", "/api/v1/announcements", "/api/v1/deai/zhuque",
  "/api/v1/tianmo/scan/platforms", "/api/v1/account/free-plan",
  DESKTOP_OAUTH_POLL_PATH, OAUTH_EXCHANGE_PATH,
]);
/** 朱雀配置只读：改配置是平台管理员在云端做的事。 */
const READ_ONLY = new Set(["/api/v1/deai/zhuque-config", "/api/v1/platform/creation-report"]);

/** 平台资产（原型、模板、流派）的封面：本机没有这条资产就去云端取。 */
const COVER_FALLBACK = /^\/api\/v1\/covers\/file\/asset\/[^/]+$/u;

export function isCloudRoute(path: string, method: string): boolean {
  if (path === DESKTOP_OAUTH_POLL_PATH) return method === "GET";
  if (path === OAUTH_EXCHANGE_PATH) return method === "POST";
  if (path === "/api/v1/deai/zhuque") return method === "POST";
  if (READ_ONLY.has(path)) return method === "GET";
  return EXACT.has(path) || PREFIXES.some(prefix => path.startsWith(prefix));
}

/** 需要先放过本机（本机有就用本机的）、404 才转发云端的路径。 */
export function isLocalFirstFallback(path: string, method: string): boolean {
  return method === "GET" && COVER_FALLBACK.test(path);
}

const FORWARD_REQUEST_HEADERS = ["authorization", "x-skoob-user", "content-type", "accept", "accept-language", "last-event-id", "x-skoob-refresh"];
const DROP_RESPONSE_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "access-control-allow-origin", "access-control-allow-credentials", "set-cookie"]);

/** 云源统一走 runtime-env 的唯一开关（SKOOB_CLOUD_ORIGIN，兼容旧 SKOOB_TIANWANG_ORIGIN）。 */
export function cloudOrigin(): string {
  return resolveCloudOrigin() ?? "";
}

/** 云源唯一开关的只读端点：前端目录缓存键带它，换云源后旧列表自然失效。 */
export function registerCloudOriginRoute(app: Hono): void {
  app.get("/api/v1/cloud-origin", (c) => c.json({ origin: resolveCloudOrigin() }));
}

export function localCloudProxy(options: { origin?: () => string | null; fetch?: typeof fetch } = {}): MiddlewareHandler {
  const origin = options.origin ?? resolveCloudOrigin;
  const doFetch = options.fetch ?? fetch;
  return async (c, next) => {
    // 9292 可能把一条平台读委托给同机的 9002：本地直接服务，避免 9002 → 9292 → 9002 循环。
    if (c.req.header("x-skoob-relay") === "1") return next();
    const fallback = isLocalFirstFallback(c.req.path, c.req.method);
    if (fallback) {
      await next();
      if (c.res.status !== 404) return;
    } else if (!isCloudRoute(c.req.path, c.req.method)) return next();
    // 本地模式（云源显式为空）：平台数据本机服务，不偷偷回生产。
    const base = origin();
    if (!base) return next();
    const target = new URL(c.req.url);
    const upstream = new URL(target.pathname + target.search, base);
    const headers = new Headers();
    // 桌面授权登录的两个端点不携带登录态：exchange 发生在未登录时（带了也无害，但
    // 登录交换只认一次性交接码 + 原浏览器 verifier，不该借用任何登录凭证）。
    const forwardNames = c.req.path === OAUTH_EXCHANGE_PATH || c.req.path === DESKTOP_OAUTH_POLL_PATH
      ? FORWARD_REQUEST_HEADERS.filter((name) => name !== "authorization" && name !== "x-skoob-user")
      : FORWARD_REQUEST_HEADERS;
    for (const name of forwardNames) {
      const value = c.req.header(name);
      if (value) headers.set(name, value);
    }
    // 云端 exchange 校验 Origin 白名单（frontendOrigins：own origin 必过）——桌面
    // webview 的 127.0.0.1 不在白名单，拿它去撞只会 403；注入云端自己的 origin。
    if (c.req.path === OAUTH_EXCHANGE_PATH) {
      const source = c.req.header("origin");
      if (!source || !frontendOrigins(c.req.url).includes(source)) return c.json({ error: "INVALID_ORIGIN" }, 403);
      headers.set("origin", upstream.origin);
    }
    const method = c.req.method;
    const body = method === "GET" || method === "HEAD" ? undefined : await c.req.arrayBuffer();
    const send = () => doFetch(upstream, { method, headers, ...(body ? { body } : {}), redirect: "manual", signal: c.req.raw.signal });
    let res: Response;
    try {
      res = await send();
      // 云端首次验证这个令牌偶尔撞上中转站的 2 秒上限（503）；验过一次就进缓存，读请求重试一次即可
      if (res.status === 503 && (method === "GET" || method === "HEAD")) { await res.body?.cancel(); res = await send(); }
    } catch (error) {
      // 错误透出：静默 catch 会让"云端连不上"永远查不到真因（2026-11-17 单进程验收踩坑）。
      console.warn(`[cloud-proxy] ${method} ${target.pathname} 转发失败:`, error instanceof Error ? error.message : String(error));
      if (fallback) return; // 封面回退取不到就保留本机的 404
      return c.json({ error: { code: "CLOUD_UNAVAILABLE", message: "云端暂时连不上，平台数据（脑洞、扫榜、评测等）稍后再试。你的书和创作不受影响。" } }, 503);
    }
    const out = new Headers();
    res.headers.forEach((value, name) => { if (!DROP_RESPONSE_HEADERS.has(name.toLowerCase())) out.set(name, value); });
    // 云端返回的相对链接（如脑洞配图）在本地后端上也能取，因为同样走这层转发
    const response = new Response(res.body, { status: res.status, headers: out });
    // 已经走过 next() 的回退路径要替换掉本机回包；直接 return 不会生效
    if (fallback) { c.res = response; return; }
    return response;
  };
}
