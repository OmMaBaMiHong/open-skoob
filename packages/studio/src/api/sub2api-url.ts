import type { ProjectConfig } from "@skoob/core";

/** 服务地址供后端访问，环境变量优先于项目配置。 */
export function resolveSub2apiUrl(loadProjectConfig: () => Promise<ProjectConfig>): Promise<string> {
  if (process.env.SKOOB_SUB2API_URL) return Promise.resolve(process.env.SKOOB_SUB2API_URL);
  return loadProjectConfig().then(cfg => cfg.account?.sub2apiUrl ?? "http://127.0.0.1:8382");
}

/** Docker 服务名供后端访问；浏览器可使用同一账号服务的公开地址。 */
export function publicSub2apiUrl(base: string): string {
  return process.env.SKOOB_SUB2API_PUBLIC_URL?.trim().replace(/\/+$/u, "") || base;
}
