import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { DeconstructionExecution } from "../tianwang/masters.js";
import type { LLMUsage } from "./usage-cost.js";
import { noteGatewayRequestId } from "./call-log.js";

export interface CostContext {
  runId: string;
  stage?: string | (() => string);
  substep?: string;
  execution?: DeconstructionExecution;
}
export interface CostAttempt {
  id: string;
  runId: string;
  stage: string;
  substep: string;
  logicalCallId: string;
  service: string;
  model: string;
}
export interface CostResult {
  status: "succeeded" | "failed";
  durationMs: number;
  usage?: LLMUsage;
}
export interface CostRecorder {
  start(attempt: CostAttempt): Promise<void>;
  gateway(id: string, requestId: string): Promise<void>;
  finish(id: string, result: CostResult): Promise<void>;
}
const context = new AsyncLocalStorage<Partial<CostContext>>();
const transport = new AsyncLocalStorage<{
  id: string;
  recorder: CostRecorder;
}>();
let recorder: CostRecorder | undefined;
export function setCostRecorder(value: CostRecorder | undefined): void {
  recorder = value;
}
export function withCostContext<T>(
  value: Partial<CostContext>,
  fn: () => T,
): T {
  return context.run({ ...context.getStore(), ...value }, fn);
}

export function currentCostContext(): Readonly<Partial<CostContext>> | undefined { return context.getStore(); }

/** Sub2API assigns this ID itself; outgoing correlation headers are not authoritative. */
export async function captureGatewayRequestId(headers: Headers): Promise<void> {
  const id = headers?.get("x-client-request-id");
  if (id && /^[\w.:-]{1,128}$/.test(id)) noteGatewayRequestId(`client:${id}`);
  const attempt = transport.getStore();
  if (!attempt) return;
  if (!attempt || !id || !/^[\w.:-]{1,128}$/.test(id)) return;
  try {
    await attempt.recorder.gateway(attempt.id, `client:${id}`);
  } catch {
    console.warn(`[cost-ledger] gateway ID persistence failed: ${attempt.id}`);
  }
}

/** Failed streams can still consume tokens; accept only a validated usage shape. */
function failureUsage(error: unknown): LLMUsage | undefined {
  if (!(error instanceof Error) || !("usage" in error)) return undefined;
  const value = error.usage;
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (![raw.promptTokens, raw.completionTokens, raw.totalTokens].every(finite)) return undefined;
  const optional = ["cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const;
  if (optional.some((key) => raw[key] !== undefined && !finite(raw[key]))) return undefined;
  let cost: LLMUsage["cost"];
  if (raw.cost && typeof raw.cost === "object") {
    const candidate = raw.cost as Record<string, unknown>;
    const fields = ["inputUsd", "outputUsd", "cacheReadUsd", "cacheWriteUsd", "totalUsd"] as const;
    if (candidate.status === "priced" && fields.every((key) => finite(candidate[key]))) {
      cost = { status: "priced", ...Object.fromEntries(fields.map((key) => [key, candidate[key]])) } as LLMUsage["cost"];
    } else if ((candidate.status === "not_billed" || candidate.status === "unpriced") && typeof candidate.reason === "string") {
      cost = { status: candidate.status, reason: candidate.reason };
    }
  }
  return {
    promptTokens: raw.promptTokens as number,
    completionTokens: raw.completionTokens as number,
    totalTokens: raw.totalTokens as number,
    ...Object.fromEntries(optional.filter((key) => raw[key] !== undefined).map((key) => [key, raw[key]])),
    ...(cost ? { cost } : {}),
  };
}

export async function recordCostAttempt<T extends { usage: LLMUsage }>(
  input: Pick<CostAttempt, "logicalCallId" | "service" | "model">,
  invoke: () => Promise<T>,
): Promise<T> {
  const scope = context.getStore();
  const sink = recorder;
  if (!scope?.runId || !sink) return invoke();
  const id = randomUUID();
  const stage = typeof scope.stage === "function" ? scope.stage() : scope.stage;
  try {
    await sink.start({
      ...input,
      id,
      runId: scope.runId,
      stage: stage ?? "unknown",
      substep: scope.substep ?? "",
    });
  } catch {
    throw new Error(
      "COST_LEDGER_UNAVAILABLE: 台账写入失败，本次模型调用未发送",
    );
  }
  const started = Date.now();
  const finish = async (result: CostResult) => {
    try {
      await sink.finish(id, result);
    } catch {
      console.warn(
        `[cost-ledger] completion persistence failed; reconciliation required: ${id}`,
      );
    }
  };
  return transport.run({ id, recorder: sink }, async () => {
    let result: T;
    try {
      result = await invoke();
    } catch (error) {
      const usage = failureUsage(error);
      await finish({ status: "failed", durationMs: Date.now() - started, ...(usage ? { usage } : {}) });
      throw error;
    }
    await finish({
      status: "succeeded",
      durationMs: Date.now() - started,
      usage: result.usage,
    });
    return result;
  });
}
