/**
 * 统一构建默认同源：Web、API 和 SSE 由9002同一个 Skoob 进程提供。
 * 独立 Vite 开发和历史部署仍支持显式 API 地址，优先级依次为：
 * VITE_API_BASE_URL（构建期）、__API_ORIGIN__（Vite 注入）、空串（同源）。
 * build:app 会将前两者置空；运行时环境变量不会改写已构建的浏览器资源。
 */
declare const __API_ORIGIN__: string | undefined;

function resolveOrigin(): string {
  const fromEnv = import.meta.env?.VITE_API_BASE_URL;
  if (typeof fromEnv === "string" && fromEnv.trim()) return fromEnv.trim().replace(/\/+$/u, "");
  if (typeof __API_ORIGIN__ === "string" && __API_ORIGIN__) {
    return __API_ORIGIN__.replace(/\/+$/u, "");
  }
  return "";
}

/** 统一部署为空串；显式独立开发配置时为后端源地址。 */
export const API_ORIGIN = resolveOrigin();

/** 统一部署保持 `/api/v1/books` 相对路径。 */
export function apiUrl(path: string): string {
  if (/^https?:\/\//iu.test(path)) return path;
  return `${API_ORIGIN}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * 跨源请求必须带上凭证，否则后端的会话 cookie 不会随请求发出，
 * 登录态在前端看来永远是"未登录"。后端相应地要允许 credentials 并回显具体 origin
 * （`Access-Control-Allow-Origin: *` 与 credentials 不能共存）。
 */
export const CREDENTIALS: RequestCredentials = "include";
