import {
  calculateCost,
  type Api as PiApi,
  type Model as PiModel,
  type Usage as PiUsage,
} from "@earendil-works/pi-ai";
import {
  getModels,
  getProviders,
  type BuiltinProvider,
} from "@earendil-works/pi-ai/compat";
import type { WorkflowUsage } from "../workflow/contracts.js";

export interface LLMPricedCost {
  readonly status: "priced";
  readonly inputUsd: number;
  readonly outputUsd: number;
  readonly cacheReadUsd: number;
  readonly cacheWriteUsd: number;
  readonly totalUsd: number;
}

export interface LLMNotBilledCost {
  readonly status: "not_billed";
  readonly reason: string;
}

export interface LLMUnpricedCost {
  readonly status: "unpriced";
  readonly reason: string;
}

export type LLMUsageCost = LLMPricedCost | LLMNotBilledCost | LLMUnpricedCost;

export interface LLMUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
  readonly totalTokens: number;
  readonly cost?: LLMUsageCost;
}

export interface LLMUsageAuthority {
  readonly service?: string;
  readonly model: string;
  readonly baseUrl: string;
}

const SERVICE_PROVIDER_ALIASES: Readonly<Partial<Record<string, BuiltinProvider>>> = {
  openai: "openai",
  anthropic: "anthropic",
  deepseek: "deepseek",
  moonshot: "moonshotai-cn",
  minimax: "minimax-cn",
  zhipu: "zai",
  google: "google",
  xai: "xai",
  mistral: "mistral",
  openrouter: "openrouter",
  githubCopilot: "github-copilot",
};

export function resolveOfficialPricingModel(
  authority: LLMUsageAuthority,
): PiModel<PiApi> | undefined {
  if (!authority.service || authority.service === "custom") return undefined;
  const provider = SERVICE_PROVIDER_ALIASES[authority.service];
  if (!provider || !getProviders().includes(provider)) return undefined;
  const model = getModels(provider).find((candidate) => candidate.id === authority.model);
  if (!model || normalizeBaseUrl(model.baseUrl) !== normalizeBaseUrl(authority.baseUrl)) return undefined;
  if (!hasKnownRates(model)) return undefined;
  return model as PiModel<PiApi>;
}

export function llmUsageFromPiUsage(
  authority: LLMUsageAuthority,
  usage: PiUsage,
): LLMUsage {
  return {
    promptTokens: usage.input,
    completionTokens: usage.output,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
    ...(usage.reasoning === undefined ? {} : { reasoningTokens: usage.reasoning }),
    totalTokens: usage.totalTokens,
    cost: resolveUsageCost(authority, usage.cost),
  };
}

export function llmUsageFromNativeTokens(input: LLMUsageAuthority & {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
  readonly totalTokens?: number;
  readonly promptIncludesCacheTokens?: boolean;
}): LLMUsage {
  const cacheReadTokens = input.cacheReadTokens ?? 0;
  const cacheWriteTokens = input.cacheWriteTokens ?? 0;
  const freshInputTokens = input.promptIncludesCacheTokens === false
    ? input.promptTokens
    : Math.max(0, input.promptTokens - cacheReadTokens - cacheWriteTokens);
  const totalTokens = input.totalTokens
    ?? freshInputTokens + cacheReadTokens + cacheWriteTokens + input.completionTokens;
  const pricingModel = resolveOfficialPricingModel(input);
  let cost: LLMUsageCost;
  if (input.service === "ollama") {
    cost = { status: "not_billed", reason: "local_ollama" };
  } else if (!pricingModel) {
    cost = {
      status: "unpriced",
      reason: input.service === "custom"
        ? "custom_gateway_pricing_unavailable"
        : "official_pricing_unavailable",
    };
  } else {
    const piUsage: PiUsage = {
      input: freshInputTokens,
      output: input.completionTokens,
      cacheRead: cacheReadTokens,
      cacheWrite: cacheWriteTokens,
      ...(input.reasoningTokens === undefined ? {} : { reasoning: input.reasoningTokens }),
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    cost = pricedCost(calculateCost(pricingModel, piUsage));
  }
  return {
    promptTokens: freshInputTokens,
    completionTokens: input.completionTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(input.reasoningTokens === undefined ? {} : { reasoningTokens: input.reasoningTokens }),
    totalTokens,
    cost,
  };
}

export function workflowUsageFromLLMUsage(usage: LLMUsage): WorkflowUsage {
  // 有些上游(自定义 OpenAI 兼容 / 网关)不返回 usage 或 totalTokens 缺失;
  // 兜底为 0,避免空 usage 写进事件后 readWorkflowPlan 校验抛
  // “usage.tokens 无效”使 review/advance 失败(书名确认后卡死)。
  const tokens = Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0
    ? Math.floor(usage.totalTokens)
    : 0;
  if (usage.cost?.status === "priced") {
    return { tokens, costUsd: usage.cost.totalUsd };
  }
  if (usage.cost?.status === "not_billed") {
    return { tokens, costUsd: 0 };
  }
  return {
    tokens,
    costUsd: 0,
    costStatus: "unpriced",
    unpricedCostReasons: [usage.cost?.reason ?? "provider_cost_unavailable"],
  };
}

function resolveUsageCost(
  authority: LLMUsageAuthority,
  providerCost: PiUsage["cost"],
): LLMUsageCost {
  if (authority.service === "ollama") {
    return { status: "not_billed", reason: "local_ollama" };
  }
  if (authority.service === "custom") {
    return { status: "unpriced", reason: "custom_gateway_pricing_unavailable" };
  }
  if (!resolveOfficialPricingModel(authority)) {
    return { status: "unpriced", reason: "official_pricing_unavailable" };
  }
  return pricedCost(providerCost);
}

function pricedCost(cost: PiUsage["cost"]): LLMPricedCost {
  return {
    status: "priced",
    inputUsd: cost.input,
    outputUsd: cost.output,
    cacheReadUsd: cost.cacheRead,
    cacheWriteUsd: cost.cacheWrite,
    totalUsd: cost.total,
  };
}

function hasKnownRates(model: PiModel<PiApi>): boolean {
  return [model.cost.input, model.cost.output, model.cost.cacheRead, model.cost.cacheWrite]
    .some((rate) => Number.isFinite(rate) && rate > 0);
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/u, "");
}
