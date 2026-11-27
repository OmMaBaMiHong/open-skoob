import type { SkoobModel } from "./types.js";
import { getAllEndpoints, getEndpoint } from "./index.js";
import { getLegacyEndpoint } from "./legacy-cards.js";

/**
 * provider id 优先级。Layer 2 全局扫时同 id 多条匹配按这个顺序取第一条，
 * 保证结果确定性。白名单外的 provider 视同 999（排最后）。
 */
const PROVIDER_PRIORITY: readonly string[] = [
  "anthropic", "openai", "google", "deepseek", "bailian", "moonshot", "kimicode",
  "zhipu", "minimax", "xai",
  "siliconcloud",
  "openrouter", "aihubmix", "novita",
];

/**
 * 三层 lookup：
 * - Layer 1: 已知 provider 精确查（整串比较，不拆斜线）
 * - Layer 2: 全局扫所有 provider 的 models，按 provider id 优先级取第一条
 * - Layer 3: 存量服务（deepseek/moonshot 等，服务列表已下线但用户仍在用）
 * - 都 miss: 返回 undefined，调用方走保守默认
 *
 * Layer 3 是必需的：内置服务收敛到 GAOTK + CUSTOM 之后，存量配置查不到模型卡，
 * 上下文窗口就退回 128K 兜底。实测 `deepseek-v4-flash` 真实窗口 100 万，
 * 却被按 12.8 万拦下——拆长篇时归并与资产抽取接连报「超出上下文窗口」，
 * 而那个限制根本不存在。
 *
 * 不做斜线前缀拆分。lobe 的 processModelList 证实了"靠调用入口带 provider 消歧"
 * 是对的做法，斜线拆分对 PPIO / SiliconCloud 原生命名会误匹配。
 */
export function lookupModel(
  serviceId: string,
  modelId: string,
): SkoobModel | undefined {
  const lowerId = modelId.toLowerCase();

  const provider = getEndpoint(serviceId);
  if (provider) {
    const hit = provider.models.find((m) => m.id.toLowerCase() === lowerId);
    if (hit) return hit;
  }

  /**
   * Layer 3 只认**明确配置的存量服务**，不参与全局扫。
   *
   * 用户把 service 写成 `deepseek`，就是在说「这是 DeepSeek 官方端点」，
   * 按它的模型卡取窗口与最大输出是准确的。
   *
   * 而 `custom` 是自填 baseUrl 的自定义端点——同一个模型名在中转站上的
   * 实际能力未知（限流、截断、改过的上下文长度都可能），那里保守兜底才对。
   * 所以这一层不做全局扫，避免把官方参数套到未知端点上。
   */
  const legacy = getLegacyEndpoint(serviceId);
  if (legacy) {
    const hit = legacy.models.find((m) => m.id.toLowerCase() === lowerId);
    if (hit) return hit;
  }

  const matches: Array<{ model: SkoobModel; providerId: string }> = [];
  for (const p of getAllEndpoints()) {
    const hit = p.models.find((m) => m.id.toLowerCase() === lowerId);
    if (hit) matches.push({ model: hit, providerId: p.id });
  }
  if (matches.length === 0) return undefined;

  matches.sort((a, b) => {
    const ai = PROVIDER_PRIORITY.indexOf(a.providerId);
    const bi = PROVIDER_PRIORITY.indexOf(b.providerId);
    return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
  });
  return matches[0].model;
}

/** 某 service 下可用（enabled !== false）的模型列表 */
export function listEnabledModels(serviceId: string): SkoobModel[] {
  const provider = getEndpoint(serviceId);
  if (!provider) return [];
  return provider.models.filter((m) => m.enabled !== false);
}

export function isActiveTextModel(model: SkoobModel): boolean {
  if (model.enabled === false) return false;
  if (model.status === "disabled" || model.status === "deprecated" || model.status === "nonText") return false;
  if (model.capabilities?.text === false) return false;
  if (model.capabilities?.imageOutput === true && model.capabilities?.text !== true) return false;
  return true;
}

export function listActiveTextModels(serviceId: string): SkoobModel[] {
  const provider = getEndpoint(serviceId);
  if (!provider) return [];
  return provider.models.filter(isActiveTextModel);
}
