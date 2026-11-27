/**
 * 客户端形态的奖励台账远程调用：台账（资格、中奖、入账）唯一事实源在云端，
 * 本机只上报执行事实（原件核对样本、拆完、公开）并读云端状态。
 * 请求带当前用户令牌；网络不可达抛 CloudLedgerUnavailable，路由映射 502，可重试。
 */
import { currentIdentity } from "./auth-context.js";
import { cloudOrigin } from "./local-cloud-proxy.js";

export class CloudLedgerUnavailable extends Error {
  constructor(message = "云端奖励台账暂时连不上，请稍后重试。") {
    super(message);
    this.name = "CloudLedgerUnavailable";
  }
}

export async function cloudLedgerRequest(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<{ status: number; body: any }> {
  const identity = currentIdentity();
  const headers: Record<string, string> = { accept: "application/json" };
  if (identity.accessToken) headers.authorization = `Bearer ${identity.accessToken}`;
  if (identity.userId) headers["x-skoob-user"] = identity.userId;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(`${cloudOrigin()}${path}`, {
      method: init.method ?? "GET", headers, cache: "no-store",
      signal: init.signal,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new CloudLedgerUnavailable();
  }
  const body: any = await response.json().catch(() => null);
  if (response.status >= 500) throw new CloudLedgerUnavailable(body?.error?.message ?? "云端奖励台账暂时不可用，请稍后重试。");
  return { status: response.status, body };
}
