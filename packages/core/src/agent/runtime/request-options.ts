import { SKOOB_NATIVE_POLICY_FIELDS, type SkoobNativeModel, type SkoobNativeRequestOptions } from "../delegation/native-protocol.js";
import { clampTemperatureForModel, type LLMClient } from "../../llm/provider.js";
import { currentLlmCallScope } from "../../llm/call-log.js";
import { resolveRequestCapabilities, resolveThinkingPatch } from "../../llm/model-capabilities.js";
import { resolveThinkingEnabled } from "../../llm/thinking-policy.js";


export type NativeParentDefaults = Pick<LLMClient["defaults"], "temperature" | "maxTokens" | "thinkingBudget" | "extra">;

/** Resolve at invocation time, inside the original parent node scope; never introduce native session defaults. */
export function resolveNativeRequestOptions(input: {
  service: string; model: SkoobNativeModel; node?: string; defaults?: NativeParentDefaults;
  temperature?: number; maxTokens?: number;
}): SkoobNativeRequestOptions {
  const allowed = resolveThinkingEnabled({ node: input.node ?? currentLlmCallScope().node });
  const { capabilities } = resolveRequestCapabilities({ service: input.service, model: input.model.id,
    baseUrl: input.model.baseUrl, thinkingFormat: input.model.compat?.thinkingFormat, api: input.model.api });
  const thinkingPatch = resolveThinkingPatch({ capabilities, api: input.model.api, model: input.model.id,
    enabled: allowed, reasoning: input.model.reasoning, extra: input.defaults?.extra });
  const { max_tokens: explicitMaxTokens, ...extra } = input.defaults?.extra ?? {};
  const maxTokens = input.maxTokens ?? (typeof explicitMaxTokens === "number" ? explicitMaxTokens : undefined);
  const payloadPatch = { ...extra, ...capabilities.alwaysPatch,
    ...thinkingPatch };
  for (const key of Object.keys(payloadPatch)) {
    if (!(SKOOB_NATIVE_POLICY_FIELDS as readonly string[]).includes(key)) throw new Error(`SUBTASK_REQUEST_POLICY_UNSUPPORTED: ${key}`);
  }
  const temperature = input.temperature ?? input.defaults?.temperature;
  return {
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(temperature === undefined ? {} : { temperature: clampTemperatureForModel(input.service, input.model.id, temperature) }),
    thinkingLevel: !allowed ? "off" : "inherit",
    ...(Object.keys(payloadPatch).length ? { payloadPatch: structuredClone(payloadPatch) } : {}),
  };
}
