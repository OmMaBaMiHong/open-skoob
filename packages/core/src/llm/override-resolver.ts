/**
 * 模型路由（modelOverrides）→ 实际 LLM 配置。
 *
 * 路由值有三种形态：
 *
 *   1. `"deepseek-v4-pro"`                     —— 只换模型 id，仍走项目默认服务商的端点；
 *   2. `{ model, service: "custom:openrouter" }` —— 换到**另一家已配置的服务商**（设置页
 *      「大模型服务配置」里的条目），baseUrl / apiKey 从那条服务配置与 secrets 里取；
 *   3. `{ model, baseUrl, apiKeyEnv? }`          —— 手写端点（旧形态，保留兼容）。
 *
 * 第 2 种是设置页下拉「除了全局 DeepSeek 还能选中转站 / OpenRouter 的模型」的基础：
 * 以前下拉只列默认服务商的模型，选了别家的 id 也只会把 id 塞给 DeepSeek 端点报 404。
 *
 * 纯函数：apiKey 由调用方通过 `serviceApiKeys` 传入（pipeline runner 是同步构造上下文的，
 * 不能在这里 await 查库）。
 */
import type { AgentLLMOverride, LLMConfig } from "../models/project.js";
import { resolveServicePreset, resolveServiceProviderFamily } from "./service-presets.js";

export interface ResolvedOverride {
  readonly model: string;
  /** null = 复用默认客户端（只换 model id）。 */
  readonly config: LLMConfig | null;
  /** 路由指向的服务商 key（与 user_credential.service_key 一致）；默认服务商时为 null。 */
  readonly service: string | null;
}

export interface ResolveOverrideOptions {
  /** 当前调用者的 serviceKey → apiKey 平表（由宿主从 user_credential 取好后传入）。 */
  readonly serviceApiKeys?: Readonly<Record<string, string>>;
  readonly env?: NodeJS.ProcessEnv;
}

type ServiceEntry = NonNullable<LLMConfig["services"]>[number];

/** 与 effective-llm-config / server 同口径：custom 服务用 `custom:<name>` 当 key。 */
export function serviceKeyOf(entry: Pick<ServiceEntry, "service" | "name">): string {
  return entry.service === "custom" ? `custom:${entry.name ?? "Custom"}` : entry.service;
}

function findServiceEntry(base: LLMConfig, serviceKey: string): ServiceEntry | undefined {
  return (base.services ?? []).find((e) => serviceKeyOf(e) === serviceKey || e.service === serviceKey);
}

function providerOf(service: string): LLMConfig["provider"] {
  if (service === "custom" || service.startsWith("custom:")) return "custom";
  return resolveServiceProviderFamily(service) ?? "openai";
}

export function resolveOverrideConfig(
  base: LLMConfig,
  override: string | AgentLLMOverride | undefined,
  options: ResolveOverrideOptions = {},
): ResolvedOverride {
  if (!override) return { model: base.model, config: null, service: null };
  if (typeof override === "string") return { model: override, config: null, service: null };

  const env = options.env ?? process.env;
  const baseKey = base.service ?? "custom";

  // 形态 2：指向另一家已配置的服务商。
  if (override.service && override.service !== baseKey) {
    const entry = findServiceEntry(base, override.service);
    const baseService = override.service.startsWith("custom:") ? "custom" : override.service;
    const preset = resolveServicePreset(baseService);
    const baseUrl = override.baseUrl ?? entry?.baseUrl ?? preset?.baseUrl ?? "";
    const apiKey = override.apiKeyEnv
      ? env[override.apiKeyEnv] ?? ""
      : options.serviceApiKeys?.[override.service] ?? "";
    if (!baseUrl) {
      // 服务商没配 baseUrl 也没有预设：退回默认端点，至少不静默丢请求。
      return { model: override.model, config: null, service: override.service };
    }
    return {
      model: override.model,
      service: override.service,
      config: {
        ...base,
        provider: override.provider ?? providerOf(baseService),
        service: baseService,
        baseUrl,
        apiKey,
        model: override.model,
        apiFormat: entry?.apiFormat ?? base.apiFormat,
        stream: override.stream ?? entry?.stream ?? base.stream,
        temperature: entry?.temperature ?? base.temperature,
      },
    };
  }

  // 形态 3：手写端点。
  if (override.baseUrl) {
    return {
      model: override.model,
      service: null,
      config: {
        ...base,
        provider: override.provider ?? base.provider,
        baseUrl: override.baseUrl,
        apiKey: override.apiKeyEnv ? env[override.apiKeyEnv] ?? "" : base.apiKey,
        model: override.model,
        stream: override.stream ?? base.stream,
      },
    };
  }

  // 形态 1 的对象写法：只换 model。
  return { model: override.model, config: null, service: null };
}

/** 客户端缓存 key：同一端点 + 同一 key 来源复用一个 client。 */
export function overrideClientCacheKey(config: LLMConfig): string {
  return [config.provider, config.service, config.baseUrl, `key:${config.apiKey.slice(-6)}`, `stream:${config.stream}`, `format:${config.apiFormat}`].join("|");
}
