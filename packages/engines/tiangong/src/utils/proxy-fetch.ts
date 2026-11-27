import { ProxyAgent, fetch as undiciFetch } from "undici";

type ProxyEnv = Record<string, string | undefined>;
// @types/node 26 的全局 RequestInit 已带 undici-types 8.9 的 dispatcher 声明，
// 直接交叉会把属性类型钉死在 8.9 上——先 Omit 再放宽为 unknown。
type FetchInitWithDispatcher = Omit<RequestInit, "dispatcher"> & { dispatcher?: unknown };

export function resolveProxyUrl(explicitProxyUrl?: string, env: ProxyEnv = process.env): string | undefined {
  const candidate = [
    explicitProxyUrl,
    env.SKOOB_LLM_PROXY_URL,
    env.HTTPS_PROXY,
    env.https_proxy,
    env.HTTP_PROXY,
    env.http_proxy,
  ].find((value) => typeof value === "string" && value.trim().length > 0)?.trim();

  if (!candidate) return undefined;
  const parsed = new URL(candidate);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported proxy protocol: ${parsed.protocol}`);
  }
  return candidate;
}

/**
 * 同一份 undici 的 ProxyAgent 只能配同一份 undici 的 fetch：Node 内置的
 * 全局 fetch（内置 undici 8.x）不接受 npm undici 6.x 的 dispatcher 实例，
 * 会被静默忽略变成直连。代理场景必须成对使用本模块导入的 undici。
 * ProxyAgent 自带连接池，按代理地址缓存复用，不要每请求新建。
 */
const proxyAgentCache = new Map<string, ProxyAgent>();
function proxyAgentFor(proxyUrl: string): ProxyAgent {
  let agent = proxyAgentCache.get(proxyUrl);
  if (!agent) {
    agent = new ProxyAgent(proxyUrl);
    proxyAgentCache.set(proxyUrl, agent);
  }
  return agent;
}

export function buildProxyFetchInit(
  init: RequestInit = {},
  explicitProxyUrl?: string,
  env: ProxyEnv = process.env,
): FetchInitWithDispatcher {
  const proxyUrl = resolveProxyUrl(explicitProxyUrl, env);
  if (!proxyUrl) return init;
  return {
    ...init,
    dispatcher: proxyAgentFor(proxyUrl),
  };
}

export function fetchWithProxy(
  input: Parameters<typeof fetch>[0],
  init: RequestInit = {},
  explicitProxyUrl?: string,
  env: ProxyEnv = process.env,
): ReturnType<typeof fetch> {
  const proxyUrl = resolveProxyUrl(explicitProxyUrl, env);
  if (!proxyUrl) return fetch(input, init);
  return undiciFetch(input as Parameters<typeof undiciFetch>[0], {
    ...init,
    dispatcher: proxyAgentFor(proxyUrl),
  } as Parameters<typeof undiciFetch>[1]) as unknown as ReturnType<typeof fetch>;
}

