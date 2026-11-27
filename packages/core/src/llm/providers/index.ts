/**
 * skoob 的 LLM 服务商注册表。
 *
 * 产品决策(2026-08-27):只内置两个入口——
 *   1. GAOTK  OpenSkoob 中转站(官方推荐,用户填 OpenSkoob key;
 *      free 分组含全部 openskoob-* 限时免费模型)
 *   2. CUSTOM 自定义端点(自填 baseUrl + apiKey)
 * 其余历史 provider 定义已下线。存量用户 skoob.json 里已配置的服务
 * (deepseek/volcengine/opencodeZen 等)不受影响:它们作为用户级自定义服务
 * 继续出现在 /api/v1/services,调用链走 baseUrl/legacy 兼容路径,
 * 温度等参数由 service-presets.ts 的 legacy 表提供。
 */

export type { SkoobEndpoint, SkoobModel, ApiProtocol, EndpointGroup } from "./types.js";

import type { SkoobEndpoint } from "./types.js";
import { GAOTK } from "./endpoints/gaotk.js";
import { CUSTOM } from "./endpoints/custom.js";

const ALL_PROVIDERS: readonly SkoobEndpoint[] = [GAOTK, CUSTOM];

const PROVIDERS_BY_ID: Map<string, SkoobEndpoint> = new Map(
  ALL_PROVIDERS.map((p) => [p.id, p]),
);

export function getAllEndpoints(): readonly SkoobEndpoint[] {
  return ALL_PROVIDERS;
}

export function getEndpoint(id: string): SkoobEndpoint | undefined {
  return PROVIDERS_BY_ID.get(id);
}
