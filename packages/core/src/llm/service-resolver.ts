import { getModel } from "@earendil-works/pi-ai/compat";
import type { Model, Api } from "@earendil-works/pi-ai";
import { resolveServiceBaseUrl, resolveServicePiProvider, resolveServicePreset } from "./service-presets.js";
import { UNIFIED_CONTEXT_WINDOW_TOKENS } from "./model-defaults.js";
import { getServiceApiKey, envVarNameForService } from "./secrets.js";
import { getEndpoint } from "./providers/index.js";
import type { SkoobEndpoint } from "./providers/types.js";
import { isApiKeyOptionalForEndpoint } from "../utils/llm-endpoint-auth.js";
import { detectDeepseekOfficialEndpoint, resolveProviderCompat } from "./provider.js";

export interface ResolvedModel {
  model: Model<Api> & { readonly outputLimitKnown?: boolean };
  apiKey: string;
  writingTemperature?: number;
  temperatureRange?: readonly [number, number];
  temperatureHint?: string;
}

export async function resolveServiceModel(
  service: string,
  modelId: string,
  projectRoot: string,
  customBaseUrl?: string,
  customApiFormat?: "chat" | "responses",
): Promise<ResolvedModel> {
  // Determine pi-ai provider
  const baseService = service.startsWith("custom:") ? "custom" : service;
  const preset = resolveServicePreset(baseService);
  const endpoint = getEndpoint(baseService);
  const piProvider = baseService === "ollama" ? "ollama" : resolveServicePiProvider(baseService) ?? "openai";
  const apiType = service.startsWith("custom:")
    ? (customApiFormat === "responses" ? "openai-responses" : "openai-completions")
    : (preset?.api ?? "openai-completions");
  const configuredBaseUrl = resolveServiceBaseUrl(service, customBaseUrl);
  const endpointModel = baseService === "minimax"
    ? endpoint?.models.find((model) => model.id === modelId || model.deploymentName === modelId)
    : undefined;

  // Get pi-ai Model — may return undefined for model IDs not in the built-in registry
  const piModel = getModel(piProvider as any, modelId as any) as Model<Api> | undefined;
  const effectiveBaseUrl = configuredBaseUrl || piModel?.baseUrl || "";
  const compat = apiType === "openai-completions"
    ? resolveProviderCompat(endpoint, effectiveBaseUrl, detectDeepseekOfficialEndpoint(endpoint?.id, effectiveBaseUrl))
    : undefined;

  if (!effectiveBaseUrl) {
    throw new Error(
      `Cannot resolve model "${modelId}" for service "${service}": no baseUrl available.`,
    );
  }

  // Resolve API key after baseUrl/provider are known so local/self-hosted endpoints
  // such as Ollama can be used without forcing a fake secret.
  let apiKey = await getServiceApiKey(projectRoot, service);
  if (!apiKey && !isApiKeyOptionalForEndpoint({ provider: preset?.providerFamily, baseUrl: effectiveBaseUrl })) {
    throw new Error(
      `API key not found for service "${service}". 登录后在「设置 → 模型与密钥」填写，或设置环境变量 ${envVarNameForService(service)}。`,
    );
  }

  const maxOutput = endpointModel?.maxOutput ?? piModel?.maxTokens;
  // OpenAI-compatible relays can advertise the vendor model ID without a Pi
  // catalog entry. Moonshot documents these Kimi K3 variants as multimodal.
  const visionModel = /^(?:moonshotai\/)?kimi-k3(?:\.1-pro)?$/iu.test(modelId);
  const model: ResolvedModel["model"] = {
    id: modelId,
    name: piModel?.name ?? modelId,
    api: apiType as Api,
    provider: piProvider,
    baseUrl: effectiveBaseUrl,
    reasoning: piModel?.reasoning ?? false,
    input: visionModel ? ["text", "image"] : piModel?.input ?? ["text"],
    cost: piModel?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: endpointModel?.contextWindowTokens ?? piModel?.contextWindow ?? UNIFIED_CONTEXT_WINDOW_TOKENS,
    // The SDK requires numeric metadata; the shared stream must not send this
    // placeholder as an output limit when no actual capability is known.
    maxTokens: maxOutput ?? 16384,
    outputLimitKnown: typeof maxOutput === "number" && maxOutput > 0,
    // Agent 直接调用 SDK，同普通 chatCompletion 使用项目客户端标识。
    ...(baseService === "gaotk" ? { headers: { "User-Agent": "Skoob/1.3.5" } } : {}),
    ...(compat ? { compat: compat as Model<Api>["compat"] } : {}),
  };

  return {
    model,
    apiKey: apiKey ?? "",
    writingTemperature: preset?.writingTemperature,
    temperatureRange: preset?.temperatureRange,
    temperatureHint: preset?.temperatureHint,
  };
}
