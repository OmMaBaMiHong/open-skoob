import { streamSimple } from "@earendil-works/pi-ai/compat";
import { createAssistantMessageEventStream, type Model, type Api, type AssistantMessage } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { applyExplicitOutputLimit, assertRequiredModelParameters, thinkingPayload, SKOOB_NATIVE_POLICY_FIELDS, withFatalResponsesNotRetried, type SkoobNativeTaskStart, type SkoobNativeUsage } from "@skoob/core";
import type { NativeModelHost } from "./model-host.js";

export const emptyNativeUsage = (): SkoobNativeUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 });
export function selectedRuntimeModel(request: SkoobNativeTaskStart, service: string): Model<Api> {
  return { ...request.model, provider: service, name: request.model.id, reasoning: request.model.reasoning ?? false,
    input: ["text"], contextWindow: request.model.contextWindow > 0 ? request.model.contextWindow : 32000,
    maxTokens: Math.max(request.model.maxTokens, request.model.requestOptions?.maxTokens ?? request.maxTokens ?? 0),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as Model<Api>;
}
export function validateExecutorRequest(request: SkoobNativeTaskStart, apiKey: string) {
  if (!apiKey) throw new Error("Missing host-selected model credential");
  if (!["openai-completions", "openai-responses", "anthropic-messages"].includes(request.model.api)) throw new Error("Unsupported native task API");
  if (request.responseFormat !== undefined) throw new Error("responseFormat is not supported by task yield mode");
  const options = request.model.requestOptions;
  if (options && (!["off", "medium", "inherit"].includes(options.thinkingLevel)
    || options.maxTokens !== undefined && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens < 1)
    || options.temperature !== undefined && !Number.isFinite(options.temperature))) throw new Error("Invalid host request options");
  for (const field of Object.keys(options?.payloadPatch ?? {})) if (!(SKOOB_NATIVE_POLICY_FIELDS as readonly string[]).includes(field)) throw new Error(`Unsupported host request policy field: ${field}`);
  const forbidden = new Set(["yield", "task", "wait", "read", "write", "edit", "bash", "exec", "eval", "python", "fetch", "web_search"]);
  if (new Set(request.tools.map(tool => tool.name)).size !== request.tools.length || request.tools.some(tool => !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(tool.name) || forbidden.has(tool.name))) throw new Error("Host tool names must be unique and must not shadow native tools");
}

/** Wrap HTTP attempts, including SDK retries, rather than accounting only logical model turns. */
export function createExecutorStream(options: {
  request: SkoobNativeTaskStart; apiKey: string; accounting: NativeModelHost; signal: AbortSignal;
  assertActive(): Promise<void>;
  nextRequestId(): string;
  onRequest(requestId: string): Promise<void>;
  onAccountingError(error: unknown): void;
  onResult(event: { requestId: string; model: string; usage: SkoobNativeUsage; stopReason: string; error?: string; gatewayRequestId?: string; httpStatus?: number;
    requestedThinking?: boolean; appliedThinkingMode?: "enabled" | "disabled" | "low" }): Promise<void>;
}): StreamFn {
  const { request, accounting } = options;
  return (model, context, streamOptions) => {
    const output = createAssistantMessageEventStream();
    let authorizationError: unknown;
    let active: { requestId: string; gatewayRequestId?: string; httpStatus?: number } | undefined;
    let appliedThinkingMode: "enabled" | "disabled" | "low" | undefined;
    const settle = async (usage: SkoobNativeUsage, stopReason: string, error?: string) => {
      if (!active) return;
      const event = { ...active, model: request.model.id, usage, stopReason, ...(error ? { error } : {}),
        ...(request.model.requestOptions ? { requestedThinking: request.model.requestOptions.thinkingLevel !== "off" } : {}),
        ...(appliedThinkingMode ? { appliedThinkingMode } : {}) };
      active = undefined;
      // Provider usage must reach the authoritative ledger even if event persistence is cancelled.
      try { await accounting.finishCall(event.requestId, event); }
      catch (error) { options.onAccountingError(error); throw error; }
      finally { await options.onResult(event); }
    };
    const transport: typeof fetch = async (url, init) => {
      if (authorizationError) throw authorizationError;
      if (active) await settle(emptyNativeUsage(), "error", "Provider retried before producing a completed response");
      const signal = AbortSignal.any([options.signal, ...(init?.signal ? [init.signal] : [])]);
      signal.throwIfAborted(); await options.assertActive();
      const requestId = options.nextRequestId();
      await options.onRequest(requestId);
      const authorization = accounting.beforeCall(requestId, request.model.id);
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([authorization, new Promise<never>((_, reject) => {
          onAbort = () => reject(new Error("SUBTASK_CANCELLED"));
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        })]);
        signal.throwIfAborted();
      } catch (error) {
        authorizationError = error;
        void accounting.cancelUnsent(requestId).catch(() => undefined);
        throw error;
      } finally { if (onAbort) signal.removeEventListener("abort", onAbort); }
      accounting.markDispatched(requestId);
      active = { requestId };
      try {
        const response = await fetch(url, { ...init, signal, redirect: "error" });
        active.httpStatus = response.status;
        active.gatewayRequestId = response.headers.get("x-client-request-id") ?? undefined;
        if (!response.ok) await settle(emptyNativeUsage(), "error", `Provider HTTP ${response.status}`);
        return response;
      } catch (error) {
        await settle(emptyNativeUsage(), signal.aborted ? "aborted" : "error", String(error));
        throw error;
      }
    };
    void (async () => {
      try {
        const policy = request.model.requestOptions;
        const maxTokens = streamOptions?.maxTokens ?? policy?.maxTokens ?? request.maxTokens;
        const native = streamSimple(model, context, { ...streamOptions, apiKey: options.apiKey, fetch: withFatalResponsesNotRetried(transport),
          signal: options.signal, transport: "sse", maxRetries: 2, ...(maxTokens === undefined ? {} : { maxTokens }),
          ...(policy?.temperature !== undefined || request.temperature !== undefined ? { temperature: policy?.temperature ?? request.temperature } : {}),
          reasoning: undefined,
          onPayload: async (payload, selected) => {
            const explicit = applyExplicitOutputLimit(payload, selected, maxTokens);
            const prepared = await streamOptions?.onPayload?.(explicit, selected) ?? explicit;
            if (!prepared || typeof prepared !== "object" || Array.isArray(prepared)) throw new Error("Invalid request payload");
            const patched = { ...prepared, ...policy?.payloadPatch };
            const wire = thinkingPayload(patched, String(selected.api), policy?.payloadPatch ?? {});
            assertRequiredModelParameters(wire, selected);
            const type = (wire.thinking as { type?: string } | undefined)?.type;
            const effort = wire.reasoning_effort ?? (wire.reasoning as { effort?: unknown } | undefined)?.effort
              ?? (wire.output_config as { effort?: unknown } | undefined)?.effort;
            appliedThinkingMode = type === "disabled" || effort === "none" ? "disabled" : effort === "low" ? "low"
              : ["enabled", "adaptive", "between_tools"].includes(type ?? "") || typeof effort === "string" ? "enabled" : undefined;
            return wire;
          },
        });
        for await (const event of native) {
          if (event.type === "done" || event.type === "error") {
            const message = event.type === "done" ? event.message : event.error;
            if (authorizationError) message.errorMessage = authorizationError instanceof Error ? authorizationError.message : String(authorizationError);
            await settle(message.usage, message.stopReason, message.errorMessage);
          }
          output.push(event);
        }
        await settle(emptyNativeUsage(), "error", "Provider ended without a terminal response");
        output.end();
      } catch (error) {
        await settle(emptyNativeUsage(), options.signal.aborted ? "aborted" : "error", String(error)).catch(() => undefined);
        const message: AssistantMessage = { role: "assistant", content: [], api: model.api, provider: model.provider,
          model: model.id, usage: { ...emptyNativeUsage(), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: options.signal.aborted ? "aborted" : "error", errorMessage: error instanceof Error ? error.message : String(error), timestamp: Date.now() };
        output.push({ type: "error", reason: message.stopReason as "error" | "aborted", error: message });
        output.end(message);
      }
    })();
    return output;
  };
}
