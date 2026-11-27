import { CLIENT_DOWNLOAD_URL } from "./platform-mode";

let cancelPendingLaunch: (() => void) | undefined;

/** 复用客户端深链和首页下载直链。浏览器以失焦或页面隐藏作为已交接的信号。 */
export function attemptClientLaunch(path: string): void {
  cancelPendingLaunch?.();

  // 保持资源页面可用，避免顶层导航到未注册的协议时显示错误页。
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.style.display = "none";
  frame.src = `skoob://open${path}`;

  let handedOff = false;
  const onBlur = () => { handedOff = true; };
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") handedOff = true;
  };
  const cleanup = () => {
    window.clearTimeout(timer);
    window.removeEventListener("blur", onBlur);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    frame.remove();
    cancelPendingLaunch = undefined;
  };
  const timer = window.setTimeout(() => {
    cleanup();
    if (handedOff) return;

    const download = document.createElement("a");
    download.href = CLIENT_DOWNLOAD_URL;
    download.download = "";
    document.body.appendChild(download);
    download.click();
    download.remove();
  }, 2000);

  cancelPendingLaunch = cleanup;
  window.addEventListener("blur", onBlur);
  document.addEventListener("visibilitychange", onVisibilityChange);
  document.body.appendChild(frame);
}
