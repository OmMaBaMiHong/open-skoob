import type { Context } from "hono";
import { zipSync } from "fflate";

/** 作品名进文件名：去掉路径分隔与控制字符，空白折叠，保留中文。 */
export function safeFileName(name: string): string {
  const cleaned = name.replace(/[/\\\0\r\n\t]/gu, " ").replace(/\s+/gu, " ").trim();
  return cleaned || "未命名";
}

export function attachmentDisposition(fileName: string): string {
  const fallback = fileName.replace(/[^A-Za-z0-9._-]+/gu, "_") || "download";
  const encoded = encodeURIComponent(fileName).replace(/['()*]/gu, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** 浏览器直下 ZIP：中文文件名走 RFC 5987 filename*。 */
export function zipDownload(c: Context, files: Record<string, Uint8Array>, fileName: string) {
  const zipped = zipSync(files, { level: 3 });
  c.header("Content-Type", "application/zip");
  c.header("Content-Disposition", attachmentDisposition(fileName));
  return c.body(zipped as unknown as ArrayBuffer);
}
