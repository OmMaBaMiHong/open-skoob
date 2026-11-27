import { useEffect } from "react";
function isTauriShell(): boolean { return Boolean((globalThis as { isTauri?: boolean }).isTauri); }

/**
 * 桌面客户端版本更新（2026-10-07 老板拍板：客户端必须有版本更新机制）。
 *
 * 业界标准做法（Tauri 官方 updater 插件）：启动时静默检查清单接口
 * （skoob.cc/downloads/desktop/latest.json，含版本号+下载地址+签名），发现新版
 * 弹确认框，同意后下载校验安装并重启。无新版零打扰；检查失败静默跳过不阻塞。
 *
 * 发布流程（发新版的人操作，见 docs/releases）：
 * 1. 改 tauri.conf.json 的 version；2. 带 TAURI_SIGNING_PRIVATE_KEY 构建签名制品；
 * 3. DMG 与 .app.tar.gz + 签名上传 skoob.cc/downloads/desktop/，重写 latest.json。
 */
export function useDesktopUpdater(): void {
  useEffect(() => {
    if (!isTauriShell()) return;
    let cancelled = false;
    void (async () => {
      try {
        const { check } = await import("@tauri-apps/plugin-updater");
        const { relaunch } = await import("@tauri-apps/plugin-process");
        const update = await check();
        if (!update || cancelled) return;
        const yes = window.confirm(`发现新版本 ${update.version}，是否立即更新？\n更新会自动下载并重启客户端。`);
        if (!yes) return;
        await update.downloadAndInstall((event) => {
          if (event.event === "Started" && event.data.contentLength) {
            console.log(`[updater] 开始下载 ${Math.round(event.data.contentLength / 1024 / 1024)}MB`);
          }
        });
        await relaunch();
      } catch (error) {
        // 更新是旁路：检查失败/下载失败一律静默，不阻塞创作
        console.warn("[updater] 版本检查失败（不影响使用）：", error);
      }
    })();
    return () => { cancelled = true; };
  }, []);
}
