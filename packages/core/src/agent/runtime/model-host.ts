import { AsyncLocalStorage } from "node:async_hooks";
import { v5 as uuidv5 } from "uuid";
import { captureGatewayRequestId, recordCostAttempt, withCostContext, type CostContext } from "../../llm/cost-context.js";
import { currentLlmCallScope, recordLlmCall } from "../../llm/call-log.js";
import { llmUsageFromNativeTokens, type LLMUsage } from "../../llm/usage-cost.js";

/** Shared provider usage receipt; independent of any executor transport. */
export interface NativeModelCallResult {
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number };
  stopReason: string;
  gatewayRequestId?: string;
  error?: string;
}

export type NativeModelBudgetOutcome =
  | { status: "settled"; actualTokens: number }
  | { status: "uncertain" }
  | { status: "released" };

/** Structural so the host remains independent of the durable budget store. */
export interface NativeModelBudget {
  reserve(logicalCallId: string): Promise<void>;
  settle(logicalCallId: string, outcome: NativeModelBudgetOutcome): Promise<void>;
  assertActive(): Promise<void>;
}

export interface NativeModelHostOptions {
  taskId: string;
  attempt: number;
  executionEpoch?: number;
  service: string;
  model: string;
  baseUrl: string;
  costContext?: Partial<CostContext>;
  budget?: NativeModelBudget;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

type CallOutcome = NativeModelCallResult | { error: string; stopReason: "aborted"; usage?: undefined };
interface PendingCall {
  authorization: ReturnType<typeof deferred<void>>;
  outcome: ReturnType<typeof deferred<CallOutcome>>;
  completion: Promise<void>;
  granted: boolean;
  dispatched: boolean;
  knownUnsent: boolean;
  received: boolean;
}

function budgetActualTokens(usage: NativeModelCallResult["usage"]): number | undefined {
  const values = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens];
  if (values.some(value => !Number.isSafeInteger(value) || value < 0)) return undefined;
  const componentTotal = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  if (!Number.isSafeInteger(componentTotal)) return undefined;
  const total = Math.max(usage.totalTokens, componentTotal);
  return total > 0 ? total : undefined;
}

/** Construct in the original request scope, before installing pipe callbacks. */
export function createNativeModelHost(options: NativeModelHostOptions) {
  const runInOwnerScope = AsyncLocalStorage.snapshot();
  const scope = { ...currentLlmCallScope() };
  const calls = new Map<string, PendingCall>();
  let closed = false;

  async function runCall(requestId: string, call: PendingCall): Promise<void> {
    const identity = ["skoob-native-model-call-v1", options.taskId, options.attempt, requestId];
    // Preserve existing first-execution IDs; a resumed model-1 is a new physical request.
    if ((options.executionEpoch ?? 1) > 1) identity.push(options.executionEpoch!);
    const logicalCallId = uuidv5(JSON.stringify(identity), uuidv5.URL);
    let usage: LLMUsage | undefined;
    let gatewayRequestId: string | undefined;
    let failure: unknown;
    let budgetReserved = false;
    let budgetSettled = false;
    let budgetSettlementFailure: unknown;
    let hasBudgetSettlementFailure = false;
    let startedAt = new Date();
    const settleBudget = async (outcome: NativeModelBudgetOutcome): Promise<void> => {
      if (!options.budget || !budgetReserved || budgetSettled) return;
      // A failed durable settlement must leave the reservation for reconciliation.
      budgetSettled = true;
      try {
        await options.budget.settle(logicalCallId, outcome);
      } catch (error) {
        budgetSettlementFailure = error;
        hasBudgetSettlementFailure = true;
        throw error;
      }
    };
    try {
      if (options.budget) {
        await options.budget.reserve(logicalCallId);
        budgetReserved = true;
        if (closed || call.received) throw new Error("MODEL_HOST_CLOSED");
      }
      await withCostContext(options.costContext ?? {}, () => recordCostAttempt({
        // The original ledger and durable budget share this stable physical-request ID.
        logicalCallId,
        service: options.service,
        model: options.model,
      }, async () => {
        // The financial start is durable before the budget and host are rechecked.
        if (options.budget) await options.budget.assertActive();
        if (closed || call.received) throw new Error("MODEL_HOST_CLOSED");
        startedAt = new Date();
        call.granted = true;
        call.authorization.resolve();
        const result = await call.outcome.promise;
        if (result.usage) {
          usage = llmUsageFromNativeTokens({
            service: options.service,
            model: options.model,
            baseUrl: options.baseUrl,
            promptTokens: result.usage.input,
            completionTokens: result.usage.output,
            cacheReadTokens: result.usage.cacheRead,
            cacheWriteTokens: result.usage.cacheWrite,
            totalTokens: result.usage.totalTokens,
            promptIncludesCacheTokens: false,
          });
        }
        // This continuation retains recordCostAttempt's transport ALS even when
        // the pipe delivers the result from an unrelated async/request scope.
        if ("gatewayRequestId" in result && result.gatewayRequestId && /^[\w.:-]{1,128}$/.test(result.gatewayRequestId)) {
          gatewayRequestId = `client:${result.gatewayRequestId}`;
          await captureGatewayRequestId(new Headers({ "x-client-request-id": result.gatewayRequestId }));
        }
        if (result.error || ["error", "aborted", "cancelled"].includes(result.stopReason)) {
          throw Object.assign(new Error(result.error || `Native model stopped: ${result.stopReason}`), { usage });
        }
        if (options.budget && budgetReserved) {
          const actualTokens = result.usage ? budgetActualTokens(result.usage) : undefined;
          try {
            await settleBudget(closed || call.knownUnsent || actualTokens === undefined
              ? { status: "uncertain" }
              : { status: "settled", actualTokens });
          } catch {
            // Preserve the provider usage in financial accounting; fail the host below.
          }
        }
        return { usage: usage! };
      }));
    } catch (error) {
      failure = error;
    }
    if (budgetReserved && !budgetSettled) {
      try {
        await settleBudget(call.granted && !call.knownUnsent ? { status: "uncertain" } : { status: "released" });
      } catch (error) {
        failure = error;
      }
    }
    if (failure) call.authorization.reject(failure);
    // A rejected financial start never became a physical model request.
    if (call.granted && !call.knownUnsent) {
      recordLlmCall({
        ...scope,
        diagnostics: { logicalCallId, physicalAttempt: 1, retryLayer: "native_host" },
        site: `delegation/${options.taskId}/${options.attempt}/${requestId}`,
        service: options.service,
        model: options.model,
        status: failure ? "failed" : "succeeded",
        ...(failure ? { error: String(failure instanceof Error ? failure.message : failure).slice(0, 300) } : {}),
        startedAt,
        durationMs: Date.now() - startedAt.getTime(),
        usage,
        gatewayRequestId,
      });
    }
    if (hasBudgetSettlementFailure) throw budgetSettlementFailure;
  }

  function stopAccepting(): void {
    closed = true;
    for (const call of calls.values()) {
      if (!call.granted) call.authorization.reject(new Error("MODEL_HOST_CLOSED"));
    }
  }

  return {
    /** Resolve means grant; replay of the same physical request cannot charge twice. */
    beforeCall(requestId: string, model: string): Promise<void> {
      if (closed) return Promise.reject(new Error("MODEL_HOST_CLOSED"));
      if (model !== options.model) return Promise.reject(new Error("MODEL_BINDING_MISMATCH"));
      const existing = calls.get(requestId);
      if (existing) return existing.authorization.promise;
      const call: PendingCall = {
        authorization: deferred<void>(), outcome: deferred<CallOutcome>(),
        completion: Promise.resolve(), granted: false, dispatched: false, knownUnsent: false, received: false,
      };
      calls.set(requestId, call);
      call.completion = runInOwnerScope(() => runCall(requestId, call));
      // finishCall/close still observe the original rejection; this handles it while neither is waiting yet.
      void call.completion.catch(() => undefined);
      return call.authorization.promise;
    },

    /** Await the ledger and emit the original observation log; do not rethrow model failures. */
    async finishCall(requestId: string, result: NativeModelCallResult): Promise<void> {
      const call = calls.get(requestId);
      if (!call) throw new Error("MODEL_REQUEST_UNKNOWN");
      if (call.knownUnsent) throw new Error("MODEL_REQUEST_NOT_DISPATCHED");
      if (!call.granted && !call.received) throw new Error("MODEL_REQUEST_NOT_AUTHORIZED");
      if (!call.received) {
        call.dispatched = true; // A provider result proves that the request was sent.
        call.received = true;
        call.outcome.resolve(result);
      }
      await call.completion;
    },

    /** Mark authorization as potentially delivered before writing it to the child pipe. */
    markDispatched(requestId: string): void {
      const call = calls.get(requestId);
      if (!call) throw new Error("MODEL_REQUEST_UNKNOWN");
      if (!call.granted || call.received || call.knownUnsent) throw new Error("MODEL_REQUEST_NOT_DISPATCHABLE");
      call.dispatched = true;
    },

    /** Refund only when the executor knows no authorization was sent to the child. */
    async cancelUnsent(requestId: string): Promise<void> {
      const call = calls.get(requestId);
      if (!call) throw new Error("MODEL_REQUEST_UNKNOWN");
      if (call.dispatched) throw new Error("MODEL_REQUEST_ALREADY_DISPATCHED");
      if (!call.knownUnsent) {
        call.knownUnsent = true;
        if (!call.received) {
          call.received = true;
          call.outcome.resolve({ error: "Native model request was not dispatched", stopReason: "aborted" });
        }
      }
      await call.completion;
    },

    /** Stop new physical grants without deciding outcomes for calls already granted. */
    stopAccepting,

    async close(reason = "Native task closed before model result"): Promise<void> {
      stopAccepting();
      for (const call of calls.values()) {
        if (!call.received) {
          call.received = true;
          call.outcome.resolve({ error: reason, stopReason: "aborted" });
        }
      }
      const results = await Promise.allSettled([...calls.values()].map((call) => call.completion));
      const errors = results.filter((result): result is PromiseRejectedResult => result.status === "rejected").map(result => result.reason);
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "MODEL_HOST_CLOSE_FAILED");
    },
  };
}

export type NativeModelHost = ReturnType<typeof createNativeModelHost>;
