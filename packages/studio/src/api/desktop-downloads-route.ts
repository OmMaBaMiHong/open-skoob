/**
 * 桌面客户端版本更新的制品托管（Tauri 官方 updater 机制的服务端半边）。
 *
 * 客户端启动时 GET /downloads/desktop/latest.json 检查新版本（tauri-plugin-updater），
 * 发现新版下载 manifest 指向的制品并用内嵌公钥验签安装。文件放 api 容器持久卷
 * /data/downloads/desktop/（生产=宿主机 /opt/skoob/shared/app-data/downloads/desktop），
 * 发新版 = scp 三个文件（app.tar.gz / .sig / latest.json）进这个目录，无需改镜像。
 * 只读 + 文件名白名单 + no-store（latest.json 每次要新的）。
 */
import { Hono } from "hono";
import { createReadStream, existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

const MIME: Readonly<Record<string, string>> = {
  ".json": "application/json; charset=utf-8",
  ".gz": "application/gzip",
  ".dmg": "application/x-apple-diskimage",
  ".msi": "application/x-msi",
  ".exe": "application/x-msdownload",
  ".sig": "text/plain; charset=utf-8",
};

/** 桌面制品目录：updater 与官网直链下载共用一处，发新版只 scp 文件不改镜像。 */
export function desktopDownloadsDir(): string {
  return resolve(process.env.SKOOB_DESKTOP_DOWNLOADS_DIR?.trim()
    || (process.env.SKOOB_RUNTIME === "local" ? ".desktop-downloads" : "/data/downloads/desktop"));
}

export function desktopDownloadsRoutes() {
  const app = new Hono();
  const dir = desktopDownloadsDir();

  app.get("/downloads/desktop/latest.json", async (c) => {
    const manifest = join(resolve(dir), "latest.json");
    if (!existsSync(manifest)) return c.json({ error: "NO_RELEASE", message: "暂无可用版本清单。" }, 404);
    return c.body(await readFile(manifest, "utf-8"), 200, { "Content-Type": MIME[".json"]!, "Cache-Control": "no-store" });
  });

  app.get("/downloads/desktop/:file", async (c) => {
    const name = basename(c.req.param("file"));
    if (!/^[A-Za-z0-9._-]+$/u.test(name)) return c.json({ error: "INVALID_NAME" }, 400);
    const file = join(resolve(dir), name);
    if (!existsSync(file) || !statSync(file).isFile()) return c.json({ error: "NOT_FOUND" }, 404);
    const ext = name.slice(name.lastIndexOf("."));
    c.header("Content-Type", MIME[ext] ?? "application/octet-stream");
    c.header("Content-Length", String(statSync(file).size));
    return c.body(createReadStream(file) as unknown as ReadableStream, 200);
  });

  return app;
}
