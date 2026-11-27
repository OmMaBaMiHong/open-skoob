import type {
  EngineEndpointConfig,
} from "./http.js";
import { createEngineFetcher } from "./http.js";
import { createRemoteTianmoHotboard } from "./tianmo-remote.js";
import { createRemoteTianyanPipeline } from "./tianyan-remote.js";
import { createRemoteTianwangClient } from "./tianwang-remote.js";
import type { TianmoHotboardPort } from "../tianmo.js";
import type { TianyanPipelinePort } from "../tianyan.js";
import type { TianwangClient } from "../tianwang.js";

/** 三引擎付费云 API 的统一远端客户端集合。 */
export interface RemoteEngineClients {
  readonly tianwang: TianwangClient;
  readonly tianyan: TianyanPipelinePort;
  readonly tianmo: TianmoHotboardPort;
}

/**
 * 从环境变量构造远端引擎客户端。
 * - SKOOB_ENGINE_API_BASE_URL:引擎云 API 地址
 * - SKOOB_ENGINE_API_KEY:计费 API Key
 * 任一缺失时返回 null,由调用方降级到本地实现或禁用对应能力。
 */
export function remoteEngineClientsFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): RemoteEngineClients | null {
  const baseUrl = env.SKOOB_ENGINE_API_BASE_URL?.trim();
  const apiKey = env.SKOOB_ENGINE_API_KEY?.trim();
  if (!baseUrl || !apiKey) return null;
  return createRemoteEngineClients({ baseUrl, apiKey });
}

export function createRemoteEngineClients(config: EngineEndpointConfig): RemoteEngineClients {
  const engineFetch = createEngineFetcher(config);
  return {
    tianwang: createRemoteTianwangClient({ fetch: engineFetch }),
    tianyan: createRemoteTianyanPipeline({ fetch: engineFetch }),
    tianmo: createRemoteTianmoHotboard({ fetch: engineFetch }),
  };
}
