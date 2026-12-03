import { CREDENTIALS } from "./api-origin";
import { authHeaders } from "./auth-storage";

/** 带登录头取文件并触发浏览器保存；文件名优先取响应 Content-Disposition。 */
export async function downloadLibraryFile(url: string, fallbackName: string) {
  const response = await fetch(url, { credentials: CREDENTIALS, headers: authHeaders() });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: { message?: string } | string } | null;
    const message = typeof body?.error === "string" ? body.error : body?.error?.message;
    throw new Error(message || `下载失败（${response.status}），请重试。`);
  }
  const disposition = response.headers.get("Content-Disposition") ?? "";
  const encoded = /filename\*=UTF-8''([^;]+)/iu.exec(disposition)?.[1];
  const plain = /filename="([^"]+)"/iu.exec(disposition)?.[1];
  const name = encoded ? decodeURIComponent(encoded) : plain || fallbackName;
  const objectUrl = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = objectUrl; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}