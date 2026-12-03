import { randomUUID } from "node:crypto";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import type { Api, Model, Context as PiContext, SimpleStreamOptions, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { applyExplicitOutputLimit, assertRequiredModelParameters, thinkingPayload, assertWithinContextWindow, estimatePiContextTokens, PROVIDER_TRANSIENT_RETRY_COUNT } from "../../llm/provider.js";
import { resolveThinkingEnabled } from "../../llm/thinking-policy.js";
import { resolveRequestCapabilities, resolveThinkingPatch } from "../../llm/model-capabilities.js";
import { currentLlmCallScope, recordLlmCall, type LlmCallDiagnostics } from "../../llm/call-log.js";
import { classifyWorkflowError } from "../../workflow/retry-policy.js";

export function guardedStreamSimple<TApi extends Api>(
  model: Model<TApi>,
  context: PiContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const reservedOutputTokens = options?.maxTokens ?? 0;
  assertWithinContextWindow({
    piModel: model,
    model: model.id,
    estimatedInputTokens: estimatePiContextTokens(context),
    reservedOutputTokens,
  });
  // Agent 链路与 completeLLM 对齐统一瞬时重试（429/5xx 等，共 1+N 次尝试）。
  // pi-ai 只重试首包之前的失败（流开始后不重发），不会把已吐给用户的内容重复一遍；
  // 上一版不传 maxRetries 时 pi-ai 默认 0 次，中转站一次 504 就判死整轮会话
  // （2026-10-07 用户调整章纲即此形态）。错误文案仍按原样透出，这里不做任何改写。
  const streamOpts = withPlatformThinkingPolicy(model, options);
  const allowed = resolveThinkingEnabled({ node: currentLlmCallScope().node });
  const capabilities = resolveRequestCapabilities({ service: model.provider, model: model.id, baseUrl: model.baseUrl, api: model.api }).capabilities;
  const diagnostics: LlmCallDiagnostics & { httpStatus?: number; retryAfterMs?: number } = { logicalCallId: randomUUID(), retryLayer: "pi_transport",
    requestedThinking: allowed, appliedThinkingMode: !allowed && capabilities.thinkingAlwaysOn ? "low" : allowed ? "enabled" : "disabled" };
  let gatewayRequestId: string | undefined;
  const scope = currentLlmCallScope();
  const stream = streamSimple(model, context, { ...streamOpts,
    maxRetries: scope.workflowId || scope.retryOwner ? 0 : streamOpts?.maxRetries ?? PROVIDER_TRANSIENT_RETRY_COUNT,
    ...(FETCH_INJECTABLE_APIS.has(String(model.api)) ? { fetch: withFatalResponsesNotRetried(streamOpts?.fetch) } : {}),
    onPayload: async (payload, payloadModel) => {
      const explicit = applyExplicitOutputLimit(payload, payloadModel, options?.maxTokens);
      const wire = (await streamOpts?.onPayload?.(explicit, payloadModel)) ?? explicit;
      if (wire && typeof wire === "object") {
        const cached = applyStreamPromptCaching(wire as Record<string, unknown>, String(payloadModel.api), capabilities);
        assertRequiredModelParameters(cached, payloadModel);
        return cached;
      }
      return wire;
    },
    onResponse: async (response, responseModel) => {
      const headers = new Headers(response.headers);
      gatewayRequestId = headers.get("x-client-request-id") ?? undefined;
      if (response.status >= 400) diagnostics.httpStatus = response.status;
      const retryAfter = headers.get("retry-after");
      if (retryAfter && Number.isFinite(Number(retryAfter))) diagnostics.retryAfterMs = Number(retryAfter) * 1000;
      await streamOpts?.onResponse?.(response, responseModel);
    },
  });
  // 调用日志：流结束后按最终消息补记一行（在当前 scope 内注册，标签随之保留）。
  const startedAt = new Date();
  void stream.result().then((message) => {
    const usage = message.usage;
    const failed = message.stopReason === "error" || message.stopReason === "aborted";
    // Pi does not distinguish supplier-reported zero from its empty placeholder.
    const hasObservedUsage = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens].some(value => Number.isFinite(value) && value > 0);
    recordLlmCall({
      service: String(model.provider), model: model.id, diagnostics, gatewayRequestId,
      status: failed ? "failed" : "succeeded",
      ...(message.errorMessage ? { error: message.errorMessage.slice(0, 300) } : {}),
      startedAt, durationMs: Date.now() - startedAt.getTime(),
      ...(hasObservedUsage ? { usage: { promptTokens: usage.input, completionTokens: usage.output, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite, totalTokens: usage.totalTokens } } : {}),
    });
  }).catch((error: unknown) => {
    // 审计 P0-3：result() 本身 reject（网络掐断、流异常终止——正是崩溃重试高发形态）
    // 此前一行都不记，"按节点归因 token"在 agent 会话路径系统性偏低。usage 未知，保持缺失。
    recordLlmCall({
      service: String(model.provider), model: model.id, diagnostics, gatewayRequestId,
      status: "failed",
      error: (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 300),
      startedAt, durationMs: Date.now() - startedAt.getTime(),
    });
  });
  return stream;
}

// Google/Vertex 适配器拒绝自定义 fetch，只给接受它的协议套上。
const FETCH_INJECTABLE_APIS = new Set(["openai-completions", "openai-responses", "azure-openai-responses", "anthropic-messages"]);

/**
 * pi-ai 在调用内会把所有 429/5xx 都重发，包括写在 429 正文里的套餐额度用尽、分组禁用。
 * 非临时错误的响应补上 `x-should-retry: false`，让它立刻失败，原文仍交给调用方展示。
 */
export function withFatalResponsesNotRetried(base: typeof fetch = globalThis.fetch): typeof fetch {
  return async (input, init) => {
    const response = await base(input, init);
    if (response.ok || response.headers.has("x-should-retry")) return response;
    const body = await response.clone().text().catch(() => "");
    if (classifyWorkflowError(`${response.status} ${body}`) === "transient") return response;
    const headers = new Headers(response.headers);
    headers.set("x-should-retry", "false");
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  };
}

function applyStreamPromptCaching(
  payload: Record<string, unknown>,
  api: string,
  capabilities: { readonly supportsPromptCaching?: boolean },
): Record<string, unknown> {
  if (!capabilities.supportsPromptCaching) return payload;
  if (api === "anthropic-messages") {
    let next: Record<string, unknown> = payload;
    const system = payload.system;
    if (typeof system === "string" && system.trim()) {
      next = { ...next, system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] };
    } else if (Array.isArray(system) && system.length > 0 && !system.some(b => b && typeof b === "object" && "cache_control" in b)) {
      const updated = system.map((block, index) =>
        index === system.length - 1 && block && typeof block === "object"
          ? { ...(block as Record<string, unknown>), cache_control: { type: "ephemeral" } }
          : block);
      next = { ...next, system: updated };
    }
    // For multi-turn tool sessions, place one incremental cache breakpoint on the penultimate message
    // so subsequent tool steps hit cached prefix instead of re-prefilling 20k-40k tokens every turn.
    const messages = next.messages;
    if (Array.isArray(messages) && messages.length >= 2) {
      const hasMessageCache = messages.some(msg => {
        const content = (msg as { content?: unknown })?.content;
        return Array.isArray(content) && content.some(part => part && typeof part === "object" && "cache_control" in part);
      });
      if (!hasMessageCache) {
        const targetIdx = messages.length - 2;
        const target = messages[targetIdx] as { role?: string; content?: unknown } | undefined;
        if (target && typeof target === "object") {
          let patchedTarget: Record<string, unknown> | undefined;
          if (typeof target.content === "string" && target.content.trim()) {
            patchedTarget = { ...target, content: [{ type: "text", text: target.content, cache_control: { type: "ephemeral" } }] };
          } else if (Array.isArray(target.content) && target.content.length > 0) {
            const lastIdx = target.content.length - 1;
            const lastPart = target.content[lastIdx];
            if (lastPart && typeof lastPart === "object" && (lastPart as { type?: string }).type !== "thinking") {
              patchedTarget = {
                ...target,
                content: target.content.map((part, i) => i === lastIdx ? { ...(part as Record<string, unknown>), cache_control: { type: "ephemeral" } } : part),
              };
            }
          }
          if (patchedTarget) {
            const updatedMessages = messages.slice();
            updatedMessages[targetIdx] = patchedTarget;
            next = { ...next, messages: updatedMessages };
          }
        }
      }
    }
    return next;
  }
  if (api.endsWith("-responses") && payload.prompt_cache_options === undefined) {
    return { ...payload, prompt_cache_options: { mode: "implicit", ttl: "30m" } };
  }
  return payload;
}

/**
 * 沿用平台能力表：始终参数（如推理分离）不受思考开关影响；关思考参数覆盖始终参数。
 * 默认开思考的兼容端点由能力表显式关闭，不把 OpenAI 参数注入其它协议。
 */
function withPlatformThinkingPolicy<TApi extends Api>(
  model: Model<TApi>,
  options: SimpleStreamOptions | undefined,
): SimpleStreamOptions | undefined {
  const responses = String(model.api).endsWith("-responses");
  if (String(model.api) !== "openai-completions" && !responses && String(model.api) !== "anthropic-messages") return options;
  const compat = (model as { compat?: { thinkingFormat?: unknown } }).compat;
  const capabilities = resolveRequestCapabilities({ service: model.provider, model: model.id, baseUrl: model.baseUrl, thinkingFormat: compat?.thinkingFormat, api: model.api }).capabilities;
  const thinkingAllowed = resolveThinkingEnabled({ node: currentLlmCallScope().node });
  const thinkingPatch = resolveThinkingPatch({ capabilities, api: model.api, model: model.id, enabled: thinkingAllowed, reasoning: model.reasoning });
  if (!capabilities.alwaysPatch && !thinkingPatch) return options;
  const patch = { ...capabilities.alwaysPatch, ...thinkingPatch };
  const previous = options?.onPayload;
  const { reasoning: _reasoning, ...rest } = options ?? {};
  return {
    ...(!thinkingAllowed ? rest : options),
    onPayload: async (payload, payloadModel) => {
      const patched = (await previous?.(payload, payloadModel)) ?? payload;
      if (!patched || typeof patched !== "object") return patched;
      const payloadWithPolicy = { ...(patched as Record<string, unknown>), ...patch };
      return thinkingPayload(payloadWithPolicy, String(model.api), patch);
    },
  };
}

