/**
 * 通用模型调用日志：每一次物理请求（含失败、重试）一行。
 *
 * 与拆书的财务台账（cost-context / deconstruction_cost_call）分开：
 * - 台账要求先落库再发请求、失败即阻断，是财务语义；
 * - 这里是观测语义：写入异步、失败只告警，**绝不影响模型调用本身**。
 *
 * 节点标签靠 AsyncLocalStorage 从入口往下传：工作流 harness 标步骤，
 * 各功能入口（仿真、写正文、智能体会话、天工、天魔……）标 node。
 * 中转站回传的 x-client-request-id 一并记下，可与中转站 usage_logs 逐条对账。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { LLMUsage } from "./usage-cost.js";

export interface LlmCallScope {
  /** The durable task owns the retry budget; provider transports must not multiply it. */
  readonly retryOwner?: "agent";
  /** 工作流步骤类型（worldview / outline / chapter_write …）。 */
  readonly step?: string;
  /** 步骤实例 ID（chapter_write-12）。 */
  readonly stepId?: string;
  readonly workflowId?: string;
  /** 工作流步骤尝试；与供应商内部重试及章节重写代次分别记录。 */
  readonly attempt?: number;
  readonly stage?: string;
  readonly bookId?: string;
  /** 所属章节：成本递减曲线按章聚合；工作流步骤输入带 chapterNumber 时由 harness 自动标注。 */
  readonly chapterNumber?: number;
  /** 功能节点，越内层越具体（sim.decision / chapter.writer / agent.book …）。 */
  readonly node?: string;
  /**
   * 归属用户：后台任务（创作循环、仿真等）不在请求上下文里，currentIdentity 拿不到，
   * 由入口显式传入；sink 优先用它，其次才落请求上下文的身份。可空与账本列对齐。
   */
  readonly ownerUserId?: string | null;
}

export interface LlmCallRecord extends LlmCallScope {
  readonly diagnostics?: LlmCallDiagnostics;
  readonly callId: string;
  /** 自动取自调用栈：provider 之外的第一层调用方（函数 + 文件），无需逐个调用点打标签。 */
  readonly site?: string;
  readonly service: string;
  readonly model: string;
  readonly status: "succeeded" | "failed";
  readonly error?: string;
  readonly startedAt: Date;
  readonly durationMs: number;
  readonly usage?: LLMUsage;
  readonly gatewayRequestId?: string;
}

export interface LlmCallDiagnostics {
  readonly requestedThinking?: boolean;
  readonly appliedThinkingMode?: "enabled" | "disabled" | "low";
  readonly logicalCallId?: string;
  readonly physicalAttempt?: number;
  readonly retryLayer?: "provider" | "pi_transport" | "native_host";
  readonly httpStatus?: number;
  readonly code?: string;
  readonly syscall?: string;
  readonly hostname?: string;
  readonly origin?: "gateway" | "upstream" | "embedding";
  readonly slotType?: "user" | "account";
  readonly retryAfterMs?: number;
}

const TRANSPORT_CODE = /\b(?:UND_ERR_[A-Z_]+|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE)\b/;

/** Keep only transport facts and known codes, never provider prose or request bodies. */
export function llmFailureDiagnostics(error: unknown): LlmCallDiagnostics {
  const texts: string[] = [];
  let httpStatus: number | undefined;
  let syscall: string | undefined, hostname: string | undefined;
  const seen = new Set<unknown>();
  const visit = (value: unknown): void => {
    if (value == null || seen.has(value)) return;
    seen.add(value);
    if (typeof value === "string") { texts.push(value); return; }
    if (typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    if (typeof row.status === "number" && row.status >= 100 && row.status <= 599) httpStatus ??= row.status;
    if (typeof row.code === "string" && row.code.match(TRANSPORT_CODE)?.[0] === row.code) {
      if (typeof row.syscall === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(row.syscall)) syscall ??= row.syscall;
      if (typeof row.hostname === "string" && /^[A-Za-z0-9_.:[\]-]+$/.test(row.hostname)) hostname ??= row.hostname;
    }
    for (const key of ["message", "code", "type", "error", "cause", "body"]) visit(row[key]);
  };
  visit(error);
  const text = texts.join("\n");
  const status = text.match(/(?:\bHTTP\s+|^)([45]\d\d)\b/);
  if (status) httpStatus ??= Number(status[1]);
  const code = text.match(/\b(gateway_queue_full|gateway_concurrency_limit|rate_limit_exceeded|insufficient_quota|overloaded_error|INSUFFICIENT_BALANCE|DAILY_LIMIT_EXCEEDED|WEEKLY_LIMIT_EXCEEDED|MONTHLY_LIMIT_EXCEEDED|API_KEY_QUOTA_EXHAUSTED)\b/)?.[1]
    ?? text.match(/\b(rate_limit_error|upstream_error)\b/)?.[1]
    ?? text.match(TRANSPORT_CODE)?.[0]
    ?? (/embedding worker is busy/i.test(text) ? "embedding_busy" : undefined);
  const slotType = /\buser[ _-]concurrency\b|concurrency limit exceeded for user\b|"slot_type"\s*:\s*"user"/i.test(text) ? "user"
    : /\baccount[ _-]concurrency\b|concurrency limit exceeded for account\b|"slot_type"\s*:\s*"account"/i.test(text) ? "account" : undefined;
  const origin = code?.startsWith("gateway_") ? "gateway"
    : /all available accounts are currently rate-limited|upstream rate limit exceeded/i.test(text) ? "upstream"
      : code === "embedding_busy" ? "embedding" : undefined;
  return { ...(httpStatus ? { httpStatus } : {}), ...(code ? { code } : {}), ...(syscall ? { syscall } : {}), ...(hostname ? { hostname } : {}), ...(origin ? { origin } : {}), ...(slotType ? { slotType } : {}) };
}

export type LlmCallSink = (record: LlmCallRecord) => void | Promise<void>;

const scopeStore = new AsyncLocalStorage<LlmCallScope>();
const attemptStore = new AsyncLocalStorage<{ gatewayRequestId?: string; diagnostics?: LlmCallDiagnostics }>();
export type CapturedLlmCall = Pick<LlmCallRecord, "callId" | "service" | "model" | "status" | "usage">;
const callReferenceStore = new AsyncLocalStorage<CapturedLlmCall[]>();
let sink: LlmCallSink | undefined;

export function setLlmCallSink(value: LlmCallSink | undefined): void {
  sink = value;
}

/** 在当前作用域上叠加标签；内层 node 覆盖外层，其余字段未给出则继承。 */
export function withLlmCallScope<T>(scope: LlmCallScope, fn: () => T): T {
  const merged = { ...scopeStore.getStore() };
  for (const [key, value] of Object.entries(scope)) {
    if (value !== undefined && value !== "") (merged as Record<string, unknown>)[key] = value;
  }
  return scopeStore.run(merged, fn);
}

export function currentLlmCallScope(): LlmCallScope {
  return scopeStore.getStore() ?? {};
}

/** 保存已完成章节阶段引用的物理调用 ID；不保存 Prompt 或凭证。 */
export async function captureLlmCallIds<T>(run: () => Promise<T>): Promise<{ value: T; callIds: readonly string[]; calls: readonly CapturedLlmCall[] }> {
  const calls: CapturedLlmCall[] = [];
  const parent = callReferenceStore.getStore();
  try {
    const value = await callReferenceStore.run(calls, run);
    return { value, callIds: calls.map(call => call.callId), calls };
  } finally { parent?.push(...calls); }
}

/** 由传输层在拿到响应头时调用（与财务台账共用同一个 ID 来源）。 */
export function noteGatewayRequestId(requestId: string): void {
  const attempt = attemptStore.getStore();
  if (attempt) attempt.gatewayRequestId = requestId;
}

export function noteLlmErrorResponse(status: number, body: string, retryAfterMs: number): void {
  const attempt = attemptStore.getStore();
  if (attempt) attempt.diagnostics = { ...llmFailureDiagnostics(body), httpStatus: status, ...(retryAfterMs > 0 ? { retryAfterMs } : {}) };
}

function emit(record: LlmCallRecord): void {
  callReferenceStore.getStore()?.push({ callId: record.callId, service: record.service, model: record.model, status: record.status, usage: record.usage });
  const target = sink;
  if (!target) return;
  try {
    void Promise.resolve(target(record)).catch((error: unknown) => {
      console.warn(`[llm-call-log] 写入失败（不影响调用）：${errorKind(error)}`);
    });
  } catch (error) {
    console.warn(`[llm-call-log] 写入失败（不影响调用）：${errorKind(error)}`);
  }
}

const INTERNAL_FRAME = /[\\/]llm[\\/](provider|call-log|cost-context|model-admission)\.[jt]s|node:internal|node_modules|<anonymous>/;

/** 调用方定位：取第一帧非内部栈，格式「函数 (文件)」。 */
export function callerSite(stack = new Error().stack ?? ""): string | undefined {
  for (const line of stack.split("\n").slice(1)) {
    if (INTERNAL_FRAME.test(line)) continue;
    const match = /at (?:async )?(?:(\S+) \()?(?:file:\/\/)?([^():]+):\d+:\d+\)?/.exec(line.trim());
    if (!match) continue;
    const file = match[2]!.split(/[\\/]/).pop()!;
    return (match[1] ? `${match[1]} (${file})` : file).slice(0, 160);
  }
  return undefined;
}

function errorKind(error: unknown): string {
  // Provider errors can embed credentials, request bodies or generated prose.
  // Persist the error class and numeric HTTP status only, never its raw message.
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(error.name) ? error.name : "UnknownError";
  const status = error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? `${name} (HTTP ${status})` : name;
}

/** 包住一次物理请求：成功或失败都记一行，原样返回或抛出。 */
export async function logLlmCall<T extends { usage: LLMUsage; usageReported?: boolean }>(
  meta: { readonly service: string; readonly model: string; readonly site?: string; readonly diagnostics?: LlmCallDiagnostics },
  invoke: () => Promise<T>,
): Promise<T> {
  if (!sink && !callReferenceStore.getStore()) return invoke();
  const scope = currentLlmCallScope();
  // 调用方应在入口同步处取 site 传进来：排队/重试之后同步栈里已没有原始调用方。
  const { site = callerSite(), ...rest } = meta;
  meta = rest;
  const startedAt = new Date();
  const callId = randomUUID();
  const attempt: { gatewayRequestId?: string; diagnostics?: LlmCallDiagnostics } = {};
  return attemptStore.run(attempt, async () => {
    try {
      const result = await invoke();
      emit({ ...scope, site, ...meta, callId, status: "succeeded", startedAt, durationMs: Date.now() - startedAt.getTime(), usage: result.usageReported === false ? undefined : result.usage, gatewayRequestId: attempt.gatewayRequestId });
      return result;
    } catch (error) {
      emit({ ...scope, site, ...meta, callId, status: "failed", error: errorKind(error), diagnostics: { ...meta.diagnostics, ...llmFailureDiagnostics(error), ...attempt.diagnostics }, startedAt, durationMs: Date.now() - startedAt.getTime(), gatewayRequestId: attempt.gatewayRequestId });
      throw error;
    }
  });
}

/** 流式通道（pi-agent 智能体循环）用：调用结束后补记一行。 */
export function recordLlmCall(record: Omit<LlmCallRecord, keyof LlmCallScope | "callId"> & Partial<LlmCallScope>): void {
  emit({ ...currentLlmCallScope(), ...record, diagnostics: { ...record.diagnostics, ...llmFailureDiagnostics(record.error) }, error: record.error === undefined ? undefined : "StreamingCallError", callId: randomUUID() });
}
