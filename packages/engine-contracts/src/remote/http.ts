/**
 * 引擎云 API 共享 HTTP 客户端:API Key 认证 + 统一错误语义。
 *
 * 约定的服务端响应包络:
 *   成功 → 2xx,JSON body 即数据
 *   失败 → { error: { code: string; message: string } }
 */

export interface EngineEndpointConfig {
  /** 例如 https://api.skoob.example.com */
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
}

export class EngineApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(`[${code}] ${message} (HTTP ${status})`);
    this.name = "EngineApiError";
    this.status = status;
    this.code = code;
  }
}

interface EngineErrorResponse {
  readonly error?: { readonly code?: unknown; readonly message?: unknown };
}

export function createEngineFetcher(config: EngineEndpointConfig) {
  const fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const baseUrl = config.baseUrl.replace(/\/+$/, "");

  return async function engineFetch<T>(path: string, init?: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? 60_000);
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        signal: init?.signal ?? controller.signal,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
          ...init?.headers,
        },
      });
    } catch (error) {
      throw new EngineApiError(0, "NETWORK_ERROR", error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) {
      let body: EngineErrorResponse = {};
      try {
        body = (await response.json()) as EngineErrorResponse;
      } catch {
        // 非 JSON 错误体,保留状态码语义即可。
      }
      const code = typeof body.error?.code === "string" ? body.error.code : "ENGINE_API_ERROR";
      const message = typeof body.error?.message === "string"
        ? body.error.message
        : `Engine request failed: ${path}`;
      throw new EngineApiError(response.status, code, message);
    }
    return (await response.json()) as T;
  };
}

export type EngineFetch = ReturnType<typeof createEngineFetcher>;
