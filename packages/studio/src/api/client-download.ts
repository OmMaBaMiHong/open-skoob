/** 客户端发行包直链下载（2026-11-19 用户裁决：下载按钮直接下包，不跳中间页）。
 * 按访问平台从与 updater 相同的目录下载。macOS 没有本机制品时跳转已发布镜像。 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { Hono } from "hono";
import { desktopDownloadsDir } from "./desktop-downloads-route.js";

/** 国内镜像已发布版本：安装包发布到镜像后更新这里的版本号。 */
const DESKTOP_VERSION = "0.2.3";
const DESKTOP_MIRROR_URL = `https://files.skoob.cc/skoob-downloads/desktop/v${DESKTOP_VERSION}/Open-Skoob_${DESKTOP_VERSION}_aarch64.dmg`;
const versionOf = (name: string) => name.match(/\d+\.\d+\.\d+/u)?.[0] ?? "";

export function registerClientDownload(app: Hono): void {
  const dir = desktopDownloadsDir();
  const latest = async (windows: boolean) => {
    const extension = windows ? /(?:\.msi|[-_]setup\.exe)$/iu : /\.dmg$/iu;
    const names = (await readdir(dir)).filter(name => extension.test(name))
      .sort((a, b) => versionOf(a).localeCompare(versionOf(b), "en", { numeric: true }) || a.localeCompare(b));
    const name = names.at(-1);
    if (!name) return undefined;
    const file = join(dir, name);
    const info = await stat(file);
    return info.isFile() ? { file, name, size: info.size } : undefined;
  };
  app.get("/downloads/client", async (c) => {
    const windows = /Windows (?:NT|98|95)/iu.test(c.req.header("User-Agent") ?? "");
    c.header("Vary", "User-Agent");
    const pkg = await latest(windows).catch(() => undefined);
    if (!pkg) return windows
      ? c.json({ error: "NO_RELEASE", message: "Windows 安装包暂未发布。" }, 404)
      : c.redirect(DESKTOP_MIRROR_URL, 302);
    const contentType = windows
      ? pkg.name.toLowerCase().endsWith(".msi") ? "application/x-msi" : "application/x-msdownload"
      : "application/x-apple-diskimage";
    const filename = pkg.name.replace(/[^A-Za-z0-9._-]/gu, "_");
    const disposition = filename === pkg.name ? `attachment; filename="${filename}"`
      : `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(pkg.name).replace(/'/gu, "%27")}`;
    return new Response(Readable.toWeb(createReadStream(pkg.file)) as ReadableStream, {
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": disposition,
        "Vary": "User-Agent",
        "Content-Length": String(pkg.size),
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
  app.get("/download", (c) => c.redirect("/downloads/client", 302));
}
