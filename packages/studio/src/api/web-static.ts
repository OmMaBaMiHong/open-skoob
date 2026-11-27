import { readFile, realpath } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { Hono } from "hono";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".ico": "image/x-icon", ".mp4": "video/mp4", ".webm": "video/webm",
  ".woff": "font/woff", ".woff2": "font/woff2",
  ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml", ".json": "application/json", ".wasm": "application/wasm",
};

/*
 * 页面安全头（T0 客户端加固，2026-10-12）。
 *
 * 云端与本地 Web 都由 HTTP 服务响应安全头，保持浏览器同源加载。
 * 每条指令都对着构建产物核过：无 CDN 资源、无内联可执行脚本（index.html 里只有
 * ld+json 数据块，不受 script-src 约束）、无 eval、无 Worker、SSE 走 fetch 同源。
 * **改这条策略前必须先起真实服务看 console**——任何指令收紧都可能静默打破页面。
 */
const createCsp = () => [
  "default-src 'self'",
  "script-src 'self'", // 构建产物全是同源 module 脚本
  "style-src 'self' 'unsafe-inline'", // React 行内样式、mermaid/公式注入的 <style>
  "img-src 'self' data: blob: https:", // 签名封面与扫榜原书封面来自不同 HTTPS 图片源
  "font-src 'self' data:", // 字体全本地（/fonts/、@fontsource）
  "connect-src 'self' https://skoob.cc https://gaotk.com https://files.skoob.cc", // API/SSE 同源；云端数据与签名文件下载
  "media-src 'self' data: blob:", // 本地视频与生成物预览
  // 两形态都挂官网面：卡片在 iframe 打开 skoob:// 唤起客户端；blob: 仍用于 PDF 预览。
  "frame-src 'self' blob: skoob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");
const CSP = createCsp();

/** Register after API routes; static fallback must never turn an API error into HTML. */
export async function registerWebStatic(app: Hono, staticDir: string): Promise<void> {
  const root = await realpath(staticDir);
  const inside = (file: string) => file === root || file.startsWith(root + sep);
  const read = async (path: string) => {
    try {
      const candidate = resolve(root, "." + path);
      if (!inside(candidate)) return undefined;
      const file = await realpath(candidate);
      if (!inside(file)) return undefined;
      return await readFile(file);
    } catch { return undefined; }
  };
  const index = await read("/index.html");
  if (!index) throw new Error(`Missing Skoob Web index.html: ${root}`);

  app.get("*", async (c) => {
    let path: string;
    try { path = decodeURIComponent(c.req.path); } catch { return c.notFound(); }
    if (path === "/api" || path.startsWith("/api/")) return c.notFound();
    if (path.includes("\\") || path.includes("\0") || path.split("/").some((part) => part === "." || part === "..")) {
      return c.notFound();
    }
    const extension = extname(path).toLowerCase();
    if (extension) {
      const contentType = CONTENT_TYPES[extension];
      if (!contentType) return c.notFound();
      const file = await read(path);
      if (!file) return c.notFound();
      return new Response(file, { headers: {
        "Content-Type": contentType,
        "Cache-Control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
        "Content-Security-Policy": CSP,
        "X-Content-Type-Options": "nosniff",
      } });
    }
    if (path.startsWith("/assets/")) return c.notFound();
    // Preserve master SEO snapshots (/site/index.html, /site/docs/.../index.html).
    const clean = path.replace(/\/+$/u, "") || "/";
    const rendered = await read(clean + "/index.html");
    const fallback = rendered ?? index;
    if (!fallback) return c.notFound();
    return new Response(fallback, { headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache",
      "Content-Security-Policy": CSP,
      "X-Content-Type-Options": "nosniff",
    } });
  });
}
